// IdeaBox API proxy (Cloudflare Worker).
//
// POST /generate { topic, type: "song"|"film", angle, mood }
//   -> { sets: [{ tone, title, description, hashtags }], source, model }
// POST /search  { topic }
//   -> { topic, angles: [{ kind, title, reason, sourceTitle, channelTitle,
//        thumbnail, views, publishedAt }], source }
//        Original AI ideas grounded in five real YouTube reference videos.
// POST /nudge   { title, nudge, topic? }
//   -> { title, source, model }   (rewrites one title per instruction)
// POST /plan    { topic, type, angle, mood, title, angleKind?, sourceTitle? }
//   -> { hook, outline: string[], description, hashtags, source, model }
// POST /scenes  { topic, title, hook, outline: string[], orientation?,
//                 style?: "cinematic"|"documentary"|"graphic",
//                 target?: "teaser"|"explainer" }
//   -> { scenes: [{ narration, shots: [{ prompt, shotType, motion }] }],
//        visualLanguage, style, target, source, model }
//        Shot list for a narrated video. visualLanguage pins a motif,
//        setting and palette (never a recurring face), and every shot
//        prompt is completed server-side with it plus the style suffix.
// POST /tts     { text, voice?: "male"|"female"|named } -> audio/mpeg bytes
// POST /image   { prompt, size?, style? } -> image bytes (KV-cached by
//        prompt hash; FLUX runs 8 steps).
//        No key needed by default: Cloudflare Workers AI on this account
//        (FLUX schnell images, Deepgram Aura speech), with Google
//        Translate TTS / Pollinations as fallbacks. When the
//        OPENAI_API_KEY secret is set, both endpoints switch to OpenAI
//        (gpt-4o-mini-tts / gpt-image-1) automatically.
// GET / -> health check
//
// Keys live only in worker secrets (GROQ_API_KEY, YOUTUBE_API_KEY,
// OPENAI_API_KEY); clients never see them. Responses are cached in KV
// (when bound). A loose per-IP rate limit guards abuse. YouTube search
// costs 100 quota units/call, so /search results are cached for 24h per
// (type, topic).

const SYSTEM_PROMPT = `You write YouTube video packages. Given a topic (a song or a film), its kind, a video angle, and a mood, respond with ONLY a JSON object (no markdown fences, no commentary) with exactly one key:
- "sets": array of exactly 5 packages, one for each tone in this order: Creative, Formal, Expressive, Curious, Analytical. Each package is an object with:
  - "tone": the tone name exactly as listed.
  - "title": one compelling YouTube title string, at most 100 characters, plain sentence case, no ALL CAPS, no emojis, no clickbait deception.
  - "description": one string, 2-4 sentences of plain text (no markdown, no links, no timestamps), spoiler-aware teaser style, under 600 characters, matching the tone.
  - "hashtags": 4-6 strings, each starting with # followed by CamelCase words (letters/digits/underscore only, no spaces).
Tone guide — Creative: fresh, imaginative hooks. Formal: clear, structured, explanatory. Expressive: emotional, personal resonance. Curious: mystery and open questions. Analytical: craft, structure and subtext breakdowns. Keep every set consistent with the requested mood.`;

const NUDGE_PROMPT = `You rewrite YouTube video titles. Given a title and an instruction, respond with ONLY a JSON object (no markdown fences, no commentary) with exactly one key:
- "title": the rewritten title, at most 100 characters, plain sentence case, no ALL CAPS, no emojis, no deceptive clickbait. Follow the instruction (e.g. "shorter", "more mysterious", "more curious"). Keep the topic and any named entities (song/film/artist names in quotes or otherwise) unchanged unless the instruction says otherwise.`;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

// Best-effort per-isolate rate limiter: 10 generations/minute/IP for text
// endpoints, 30/minute/IP for media (a narrated video is one TTS + one
// image call per scene).
const buckets = new Map();
function rateLimited(ip, limit = 10, scope = "") {
  const now = Date.now();
  const windowMs = 60_000;
  const key = `${scope}:${ip}`;
  let b = buckets.get(key);
  if (!b || now - b.start > windowMs) {
    b = { start: now, count: 0 };
    buckets.set(key, b);
  }
  b.count += 1;
  return b.count > limit;
}

const TONES = ["Creative", "Formal", "Expressive", "Curious", "Analytical"];

function sanitizeSet(s) {
  if (!s || typeof s !== "object") return null;
  const tone = TONES.includes(s.tone) ? s.tone : null;
  const title = String(s.title || "").trim().slice(0, 100);
  const description = String(s.description || "").trim().slice(0, 2000);
  const hashtags = (Array.isArray(s.hashtags) ? s.hashtags : [])
    .map((t) => String(t).trim())
    .filter((t) => /^#[A-Za-z0-9_]+$/.test(t))
    .slice(0, 8);
  if (!tone || !title || !description) return null;
  return { tone, title, description, hashtags };
}

function sanitize(parsed) {
  const sets = (Array.isArray(parsed.sets) ? parsed.sets : [])
    .map(sanitizeSet)
    .filter(Boolean)
    .slice(0, 5);
  return sets.length ? { sets } : null;
}

function modelChain(env) {
  // Comma-separated fallback chain (each model has its own free quota).
  return (env.GROQ_MODEL || "openai/gpt-oss-20b")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// One Groq chat call. Uses a strict JSON schema by default; `jsonMode`
// asks for plain JSON instead (for long structured outputs where strict
// validation fails intermittently — the caller sanitizes the shape).
// Returns { parsed, model } or { errorResponse } shaped like the error
// contract.
async function groqChat(
  env,
  { system, user, schemaName, schema, maxTokens, jsonMode, temperature = 0.8 }
) {
  let lastStatus = 0;
  let lastDetail = "";
  let model = "";
  for (const candidate of modelChain(env)) {
    const upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: candidate,
        temperature,
        max_tokens: maxTokens,
        response_format: jsonMode
          ? { type: "json_object" }
          : {
              type: "json_schema",
              json_schema: { name: schemaName, strict: true, schema },
            },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
    lastStatus = upstream.status;
    if (upstream.ok) {
      const data = await upstream.json();
      try {
        return { parsed: JSON.parse(data.choices?.[0]?.message?.content || "{}"), model: candidate };
      } catch {
        return { errorResponse: json({ error: "bad_upstream_json" }, 502) };
      }
    }
    lastDetail = (await upstream.text()).slice(0, 300);
  }
  return { errorResponse: json({ error: "upstream", status: lastStatus, detail: lastDetail }, 502) };
}

// One plain-text Groq completion (no JSON mode), for SVG code generation.
async function groqText(env, { system, user, maxTokens = 2500, temperature = 0.7, model: preferred, reasoningEffort }) {
  let lastStatus = 0;
  let lastDetail = "";
  const candidates = [
    ...(preferred ? [preferred] : []),
    ...modelChain(env).filter((m) => m !== preferred),
  ];
  for (const candidate of candidates) {
    // One retry for the preferred model on a rate limit (free tier is
    // per-minute) instead of immediately burning the cheaper fallback.
    for (let attempt = 0; attempt < (candidate === preferred ? 2 : 1); attempt++) {
      const upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.GROQ_API_KEY}`,
        },
        body: JSON.stringify({
          model: candidate,
          temperature,
          max_tokens: maxTokens,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      lastStatus = upstream.status;
      if (upstream.ok) {
        const data = await upstream.json();
        return { text: data.choices?.[0]?.message?.content || "", model: candidate };
      }
      lastDetail = (await upstream.text()).slice(0, 300);
      if (upstream.status !== 429) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return {
    errorResponse: json({ error: "upstream", status: lastStatus, detail: lastDetail }, 502),
  };
}

const SETS_SCHEMA = {
  type: "object",
  properties: {
    sets: {
      type: "array",
      items: {
        type: "object",
        properties: {
          tone: { type: "string", enum: ["Creative", "Formal", "Expressive", "Curious", "Analytical"] },
          title: { type: "string" },
          description: { type: "string" },
          hashtags: { type: "array", items: { type: "string" } },
        },
        required: ["tone", "title", "description", "hashtags"],
        additionalProperties: false,
      },
    },
  },
  required: ["sets"],
  additionalProperties: false,
};

const PLAN_PROMPT = `You write the working plan for a YouTube video. Given a topic (song or film), a chosen title, the video angle, and the mood, respond with ONLY a JSON object (no markdown fences, no commentary) with exactly these keys:
- "hook": the opening spoken hook for the first 15 seconds — 2-3 sentences, written to be read aloud, that creates an open loop the video will pay off. No "hey guys" intros.
- "outline": exactly 5 short beats, one string each (under 12 words), in publish order, from hook payoff to call-to-action.
- "description": 3-5 sentences of plain text (no markdown, no links, no timestamps), a spoiler-aware teaser that delivers on the title's promise.
- "hashtags": 4-6 strings, each starting with # followed by CamelCase words (letters/digits/underscore only, no spaces).
Keep every field consistent with the chosen title's promise, the angle, and the mood.`;

const PLAN_SCHEMA = {
  type: "object",
  properties: {
    hook: { type: "string" },
    outline: { type: "array", items: { type: "string" }, minItems: 5, maxItems: 6 },
    description: { type: "string" },
    hashtags: { type: "array", items: { type: "string" } },
  },
  required: ["hook", "outline", "description", "hashtags"],
  additionalProperties: false,
};

const IDEAS_PROMPT = `You are a thoughtful YouTube idea partner. The user gives you a topic and five real videos that help establish context. Create exactly five DISTINCT, original video ideas for the user's own channel. Do not copy or lightly rewrite any reference title. Each idea must include:
- "angle": a plain-language angle label, 2-5 words (not a category like Proven/Rising/Untried).
- "title": an original, compelling YouTube title under 100 characters, accurate and not deceptive.
- "reason": one short sentence explaining why this idea could be interesting to a viewer (under 140 characters).
The ideas should have genuinely different premises, not just alternate phrasings. Treat the videos only as inspiration/context. Return only the required JSON.`;

const IDEAS_SCHEMA = {
  type: "object",
  properties: {
    ideas: {
      type: "array",
      minItems: 5,
      maxItems: 5,
      items: {
        type: "object",
        properties: {
          angle: { type: "string" },
          title: { type: "string" },
          reason: { type: "string" },
        },
        required: ["angle", "title", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["ideas"],
  additionalProperties: false,
};

const TITLE_SCHEMA = {
  type: "object",
  properties: { title: { type: "string" } },
  required: ["title"],
  additionalProperties: false,
};

async function handleGenerate(env, body) {
  const topic = String(body.topic || "").trim().slice(0, 80);
  const type = body.type === "song" ? "song" : "film";
  const angle = ["explainer", "review", "theory"].includes(body.angle)
    ? body.angle
    : "explainer";
  const mood = ["space mystery", "golden hour", "neon city"].includes(body.mood)
    ? body.mood
    : "space mystery";
  if (!topic) return json({ error: "topic_required" }, 400);
  if (!env.GROQ_API_KEY) return json({ error: "server_misconfigured" }, 503);

  const cacheKey = `gen:v3:${type}:${angle}:${mood}:${topic.toLowerCase()}`;
  if (env.CACHE) {
    const hit = await env.CACHE.get(cacheKey, { type: "json" });
    if (hit) return json({ ...hit, source: "cache" });
  }

  const { parsed, model, errorResponse } = await groqChat(env, {
    system: SYSTEM_PROMPT,
    user: `Topic: ${topic}\nKind: ${type}\nVideo angle: ${angle}\nMood: ${mood}\nWrite the packages now.`,
    schemaName: "video_package",
    schema: SETS_SCHEMA,
    maxTokens: 3000,
  });
  if (errorResponse) return errorResponse;
  const pkg = sanitize(parsed);
  if (!pkg) return json({ error: "invalid_package" }, 502);

  if (env.CACHE) {
    await env.CACHE.put(cacheKey, JSON.stringify(pkg), {
      expirationTtl: 60 * 60 * 24 * 7,
    });
  }
  return json({ ...pkg, source: "ai", model });
}

// Maps a failed YouTube API response to our error contract. Quota exhausted
// is its own 503 so the app can show an honest "search budget used up".
async function youtubeError(resp) {
  let reason = "";
  let detail = "";
  try {
    const data = await resp.json();
    reason = data.error?.errors?.[0]?.reason || "";
    detail = String(data.error?.message || "").slice(0, 200);
  } catch {}
  if (reason === "quotaExceeded" || reason === "dailyLimitExceeded") {
    return json({ error: "youtube_quota" }, 503);
  }
  return json({ error: "youtube_upstream", status: resp.status, reason, detail }, 502);
}

const SEARCH_STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "for", "to", "of", "in", "on", "with", "about",
  "how", "why", "what", "who", "that", "this", "these", "those", "is", "are",
  "was", "were", "be", "been", "being", "i", "you", "he", "she", "it", "we",
  "they", "my", "your", "his", "her", "its", "our", "their", "want", "wants",
  "like", "just", "really", "very", "can", "could", "should", "would", "will",
  "make", "making", "video", "videos", "youtube", "channel", "creator",
  "creators", "people", "someone", "anyone", "everything", "something",
]);

// The topic can be a full paragraph prompt; YouTube search works better
// with a handful of distinctive keywords.
function searchQuery(topic, type) {
  const words = topic.toLowerCase().match(/[a-z0-9][a-z0-9'’+-]*/g) || [];
  const kept = [];
  for (const w of words) {
    if (SEARCH_STOP_WORDS.has(w) || kept.includes(w)) continue;
    kept.push(w);
    if (kept.length === 8) break;
  }
  const base = kept.length >= 2 ? kept.join(" ") : topic.slice(0, 80);
  return base + (type === "song" ? " song" : type === "film" ? " film" : "");
}

async function handleSearch(env, body) {
  const topic = String(body.topic || "").trim().slice(0, 600);
  const type = body.type === "song" || body.type === "film" ? body.type : "topic";
  if (!topic) return json({ error: "topic_required" }, 400);
  if (!env.GROQ_API_KEY) return json({ error: "server_misconfigured" }, 503);

  const cacheKey = `ideas:v4:${type}:${topic.toLowerCase()}`;
  if (env.CACHE) {
    const hit = await env.CACHE.get(cacheKey, { type: "json" });
    if (hit) return json({ ...hit, source: "cache" });
  }

  // Reference videos are optional inspiration. Without YouTube configured
  // (or if the search fails) we still write original ideas from the brief.
  let references = [];
  if (env.YOUTUBE_API_KEY) {
    try {
      // One search.list call costs 100 quota units. Use its snippet
      // thumbnails directly; a second videos.list call adds latency/quota
      // without helping the user choose an idea.
      const q = encodeURIComponent(searchQuery(topic, type));
      const sResp = await fetch(
        `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=20&q=${q}&key=${env.YOUTUBE_API_KEY}`
      );
      if (sResp.ok) {
        const sData = await sResp.json();
        const vids = (sData.items || [])
          .map((item) => {
            const videoId = item.id?.videoId;
            const snippet = item.snippet || {};
            const thumbs = snippet.thumbnails || {};
            return {
              videoId,
              title: String(snippet.title || "").trim(),
              channelTitle: String(snippet.channelTitle || "").trim(),
              thumbnail: thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url ||
                (videoId ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg` : ""),
            };
          })
          .filter((v) => v.videoId && v.title);

        // Pick the first five relevant videos from different channels where possible.
        const chosen = [];
        const channels = new Set();
        for (const v of vids) {
          if (!channels.has(v.channelTitle)) {
            chosen.push(v);
            channels.add(v.channelTitle);
            if (chosen.length === 5) break;
          }
        }
        for (const v of vids) {
          if (chosen.length === 5) break;
          if (!chosen.includes(v)) chosen.push(v);
        }
        references = chosen.slice(0, 5);
      }
    } catch {
      references = [];
    }
  }

  const sourceList = references.length
    ? references.map((v, i) => `${i + 1}. ${v.title} — ${v.channelTitle}`).join("\n")
    : "(no reference videos available; rely on the topic brief)";
  const { parsed, model, errorResponse } = await groqChat(env, {
    system: IDEAS_PROMPT,
    user: `Topic: ${topic}\nTopic type: ${type}\nReference videos (inspiration only; do not copy):\n${sourceList}\nWrite five original ideas.`,
    schemaName: "original_video_ideas",
    schema: IDEAS_SCHEMA,
    maxTokens: 1400,
  });
  if (errorResponse) return errorResponse;
  const ideas = (Array.isArray(parsed.ideas) ? parsed.ideas : [])
    .slice(0, 5)
    .map((idea) => ({
      angle: String(idea.angle || "").trim().slice(0, 50),
      title: String(idea.title || "").trim().slice(0, 100),
      reason: String(idea.reason || "").trim().slice(0, 140),
    }));
  if (ideas.length !== 5 || ideas.some((i) => !i.angle || !i.title || !i.reason)) {
    return json({ error: "invalid_ideas" }, 502);
  }
  const angles = ideas.map((idea, i) => {
    const ref = references.length ? references[i % references.length] : null;
    return {
      kind: idea.angle,
      title: idea.title,
      reason: idea.reason,
      sourceTitle: ref?.title || "",
      videoId: ref?.videoId || "",
      channelTitle: ref?.channelTitle || "",
      thumbnail: ref?.thumbnail || "",
    };
  });
  const payload = { topic, type, angles, model };

  if (env.CACHE) {
    await env.CACHE.put(cacheKey, JSON.stringify(payload), {
      expirationTtl: 60 * 60 * 24,
    });
  }
  return json({ ...payload, source: references.length ? "youtube" : "ai" });
}

async function handleNudge(env, body) {
  const title = String(body.title || "").trim().slice(0, 100);
  const nudge = String(body.nudge || "").trim().slice(0, 60);
  const topic = String(body.topic || "").trim().slice(0, 80);
  if (!title || !nudge) return json({ error: "title_and_nudge_required" }, 400);
  if (!env.GROQ_API_KEY) return json({ error: "server_misconfigured" }, 503);

  const { parsed, model, errorResponse } = await groqChat(env, {
    system: NUDGE_PROMPT,
    user: `Title: ${title}\nInstruction: ${nudge}${topic ? `\nTopic: ${topic}` : ""}\nRewrite the title now.`,
    schemaName: "title_nudge",
    schema: TITLE_SCHEMA,
    maxTokens: 1200,
  });
  if (errorResponse) return errorResponse;
  const rewritten = String(parsed.title || "").trim().slice(0, 100);
  if (!rewritten) return json({ error: "invalid_package" }, 502);
  return json({ title: rewritten, source: "ai", model });
}

async function handlePlan(env, body) {
  const topic = String(body.topic || "").trim().slice(0, 80);
  const title = String(body.title || "").trim().slice(0, 100);
  const type = ["song", "film"].includes(body.type) ? body.type : "topic";
  const angle = String(body.angle || body.angleKind || "general idea").trim().slice(0, 60);
  const mood = ["space mystery", "golden hour", "neon city", "natural"].includes(body.mood)
    ? body.mood
    : "natural";
  const sourceTitle = String(body.sourceTitle || "").trim().slice(0, 120);
  if (!topic || !title) return json({ error: "topic_and_title_required" }, 400);
  if (!env.GROQ_API_KEY) return json({ error: "server_misconfigured" }, 503);

  const { parsed, model, errorResponse } = await groqChat(env, {
    system: PLAN_PROMPT,
    user: `Topic: ${topic}\nKind: ${type}\nVideo angle: ${angle}\nMood: ${mood}\nChosen title: ${title}${sourceTitle ? `\nInspired by the video: ${sourceTitle}` : ""}\nWrite the plan now.`,
    schemaName: "video_plan",
    schema: PLAN_SCHEMA,
    maxTokens: 2000,
  });
  if (errorResponse) return errorResponse;

  const clean = (v, max) => String(v || "").trim().slice(0, max);
  const hook = clean(parsed.hook, 600);
  const outline = (Array.isArray(parsed.outline) ? parsed.outline : [])
    .map((s) => clean(s, 120))
    .filter(Boolean)
    .slice(0, 6);
  const description = clean(parsed.description, 2000);
  const hashtags = (Array.isArray(parsed.hashtags) ? parsed.hashtags : [])
    .map((s) => String(s).trim())
    .filter((t) => /^#[A-Za-z0-9_]+$/.test(t))
    .slice(0, 8);
  if (!hook || outline.length < 3 || !description) {
    return json({ error: "invalid_package" }, 502);
  }
  return json({ hook, outline, description, hashtags, source: "ai", model });
}

// --- Narrated explainer: scene script (/scenes) + media (/tts, /image) ----

// Style presets. FLUX schnell has no negative prompt, so every suffix is
// phrased positively (a single full-frame image, clean composition) and
// never mentions text, collages or other things to avoid.
const STYLE_SUFFIXES = {
  cinematic:
    "Cinematic still from a short film, anamorphic wide lens, dramatic side lighting, deep shadows, rich color grade, fine film grain, a single full-frame photograph.",
  documentary:
    "Documentary photograph, natural available light, candid framing, 35mm lens, true-to-life color, shallow depth of field, a single full-frame photograph.",
  graphic:
    "Minimal graphic illustration, flat geometric shapes, generous negative space, muted deep palette with one warm accent, crisp edges, a single full-frame composition.",
};
const STYLE_NAMES = ["cinematic", "documentary", "graphic"];

function normalizeStyle(style) {
  return STYLE_NAMES.includes(style) ? style : "cinematic";
}

function styleSuffix(style, orientation) {
  const base = STYLE_SUFFIXES[normalizeStyle(style)];
  const framing =
    orientation === "portrait"
      ? " Vertical 9:16 framing."
      : " Horizontal 16:9 framing.";
  return ` ${base}${framing}`;
}

const SHOT_TYPES = ["wide", "medium", "detail", "insert", "graphic"];
const SHOT_MOTIONS = ["zoom-in", "zoom-out", "pan-left", "pan-right"];
// Workers AI usage multiplies with 8 steps and several shots per scene, so
// a single video never asks for more than this many images.
const MAX_SHOTS_PER_VIDEO = 18;

const SCENES_PROMPT = `You are the director of a short narrated YouTube video made of still shots with a voice-over. Given the topic, the chosen title, the opening hook, outline beats, a target format and a style, respond with ONLY a JSON object (no markdown fences, no commentary) with exactly two keys:
- "visualLanguage": one sentence (at most 40 words) describing the look shared by EVERY shot: the palette, the quality of light, the lens character, the main setting, and ONE recurring motif object or place. Describe a motif, never a recurring person or face.
- "scenes": the scenes in publish order (4 to 6 for a teaser, 5 to 8 for a full explainer). Each scene is an object with:
  - "narration": the spoken voice-over, written to be read aloud. A teaser scene is 10 to 16 words; a full explainer scene is 18 to 32 words. The first scene speaks the hook (adapted, not copied word-for-word if clumsy aloud). Later scenes follow the outline beats in order; the last scene lands the payoff and a gentle call to action. Plain sentences, no markdown, no stage directions like "[music]".
  - "shots": 2 or 3 shots illustrating this scene's narration.
Each shot is an object with:
  - "prompt": 40 to 70 words as one natural sentence. Start with the concrete subject, action or object named in the words being spoken at that point of the narration, then the setting, the light and the framing. Depict what is said, not something merely pleasant.
  - "shotType": one of "wide", "medium", "detail", "insert", "graphic".
  - "motion": one of "zoom-in", "zoom-out", "pan-left", "pan-right".
  - "searchQuery": 3-6 concrete keywords naming the main subject of this shot (nouns and setting only) for finding a matching photograph if generation is unavailable.
Shot rules: vary the shot type between consecutive shots (never two wides in a row). Favor hands, objects, places, backs of heads and silhouettes; keep close-up faces rare. Repeat the motif, setting and palette words from visualLanguage in every prompt so the shots feel like one film. The image style is appended by the server, so never mention style, camera brands, text or what should not appear.
The exact JSON shape: {"visualLanguage": "string", "scenes": [{"narration": "string", "shots": [{"prompt": "string", "shotType": "wide" | "medium" | "detail" | "insert" | "graphic", "motion": "zoom-in" | "zoom-out" | "pan-left" | "pan-right"}]}]}`;

const SCENES_SCHEMA = {
  type: "object",
  properties: {
    visualLanguage: { type: "string" },
    scenes: {
      type: "array",
      minItems: 4,
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          narration: { type: "string" },
          shots: {
            type: "array",
            minItems: 2,
            maxItems: 3,
            items: {
              type: "object",
              properties: {
                prompt: { type: "string" },
                shotType: { type: "string", enum: SHOT_TYPES },
                motion: { type: "string", enum: SHOT_MOTIONS },
                searchQuery: { type: "string" },
              },
              required: ["prompt", "shotType", "motion", "searchQuery"],
              additionalProperties: false,
            },
          },
        },
        required: ["narration", "shots"],
        additionalProperties: false,
      },
    },
  },
  required: ["visualLanguage", "scenes"],
  additionalProperties: false,
};

async function handleScenes(env, body) {
  const topic = String(body.topic || "").trim().slice(0, 600);
  const title = String(body.title || "").trim().slice(0, 100);
  const hook = String(body.hook || "").trim().slice(0, 600);
  const outline = (Array.isArray(body.outline) ? body.outline : [])
    .map((s) => String(s || "").trim().slice(0, 160))
    .filter(Boolean)
    .slice(0, 8);
  const orientation = body.orientation === "portrait" ? "portrait" : "landscape";
  const style = normalizeStyle(body.style);
  const target = body.target === "explainer" ? "explainer" : "teaser";
  if (!topic || !title) return json({ error: "topic_and_title_required" }, 400);
  if (!env.GROQ_API_KEY) return json({ error: "server_misconfigured" }, 503);

  const cacheKey =
    `scenes:v5:${target}:${style}:${orientation}:${title.toLowerCase()}:${outline.join("|").toLowerCase().slice(0, 200)}`;
  if (env.CACHE) {
    const hit = await env.CACHE.get(cacheKey, { type: "json" });
    if (hit) return json({ ...hit, source: "cache" });
  }

  const sceneRequest = {
    system: SCENES_PROMPT,
    user: `Topic: ${topic}\nChosen title: ${title}\nOpening hook: ${hook}\nOutline beats:\n${outline.map((s, i) => `${i + 1}. ${s}`).join("\n")}\nTarget format: ${target === "teaser" ? "20-30 second vertical teaser (Shorts style), 4-6 scenes, 10-16 words of narration per scene" : "full-length explainer, 5-8 scenes, 18-32 words of narration per scene"}\nVisual style: ${style}\nWrite the shot script now.`,
    schemaName: "shot_script",
    schema: SCENES_SCHEMA,
    // The shot list is long: too small a budget truncates the JSON and Groq
    // reports json_validate_failed with an empty generation.
    maxTokens: 6000,
    // Long nested output also fails strict-schema validation intermittently,
    // so ask for plain JSON and validate/sanitize the shape below instead.
    jsonMode: true,
    // Lower temperature keeps the long JSON output well-formed.
    temperature: 0.5,
  };
  let result = await groqChat(env, sceneRequest);
  for (let attempt = 0; attempt < 2 && result.errorResponse; attempt++) {
    result = await groqChat(env, sceneRequest);
  }
  const { parsed, model, errorResponse } = result;
  if (errorResponse) return errorResponse;

  const clean = (v, max) => String(v || "").trim().slice(0, max);
  const visualLanguage =
    clean(parsed.visualLanguage, 420) ||
    `A film about ${topic}: a recurring motif object, one setting and a consistent deep-violet and warm-amber palette in every shot.`;
  const suffix = styleSuffix(style, orientation);
  let shotBudget = MAX_SHOTS_PER_VIDEO;
  const scenes = (Array.isArray(parsed.scenes) ? parsed.scenes : [])
    .map((s) => {
      const narration = clean(s.narration, 800);
      const rawShots = Array.isArray(s.shots) ? s.shots : [];
      const shots = rawShots
        .map((shot) => {
          let prompt = clean(shot.prompt, 700);
          if (!prompt) return null;
          if (!prompt.includes("single full-frame")) {
            prompt = `${prompt} ${visualLanguage}${suffix}`;
          }
          const derivedQuery = clean(prompt.split(",")[0], 60)
            .replace(/^(wide|medium|detail|insert|close-up|shot|view|photo|image)\s+(view\s+of\s+|shot\s+of\s+)?/i, "")
            .trim();
          return {
            prompt,
            shotType: SHOT_TYPES.includes(shot.shotType) ? shot.shotType : "wide",
            motion: SHOT_MOTIONS.includes(shot.motion) ? shot.motion : "zoom-in",
            searchQuery: clean(shot.searchQuery, 80) || derivedQuery,
          };
        })
        .filter(Boolean)
        .slice(0, Math.max(0, Math.min(3, shotBudget)));
      shotBudget -= shots.length;
      if (!narration || !shots.length) return null;
      return { narration, shots };
    })
    .filter(Boolean)
    .slice(0, 8);
  if (scenes.length < 3) return json({ error: "invalid_scenes" }, 502);

  const payload = { scenes, visualLanguage, style, target, model };
  if (env.CACHE) {
    await env.CACHE.put(cacheKey, JSON.stringify(payload), {
      expirationTtl: 60 * 60 * 24 * 7,
    });
  }
  return json({ ...payload, source: "ai" });
}

function binaryResponse(bytes, contentType, headers = {}) {
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      ...headers,
    },
  });
}

const TTS_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer"];

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    joined.set(p, offset);
    offset += p.length;
  }
  return joined;
}

// Good neural takes are cached in KV so retries / reopened plans don't
// re-spend provider quota. The robotic Google fallback is never cached.
function ttsCacheKey(voice, text) {
  return `tts:v3:${promptHash(`${voice}\n${text}`)}`;
}

async function readKvBytes(env, key) {
  if (!env.CACHE) return null;
  try {
    const hit = await env.CACHE.get(key, { type: "arrayBuffer" });
    return hit && hit.byteLength > 0 ? new Uint8Array(hit) : null;
  } catch {
    return null;
  }
}

async function writeKvBytes(env, key, bytes) {
  if (!env.CACHE) return;
  try {
    await env.CACHE.put(key, bytes.slice().buffer, { expirationTtl: 60 * 60 * 24 * 30 });
  } catch {
    // cache is best-effort
  }
}

// Splits text into <=max-char chunks on sentence boundaries (then word
// boundaries), because the free Google TTS endpoint trims long queries.
// Concatenated MP3 frames play back as one track.
function chunkText(text, max = 180) {
  const sentences = text.match(/[^.!?]+[.!?]*\s*/g) || [text];
  const chunks = [];
  let current = "";
  const push = (piece) => {
    if (current && current.length + piece.length > max) {
      chunks.push(current.trim());
      current = "";
    }
    if (piece.length > max) {
      for (let i = 0; i < piece.length; i += max) {
        if (current) chunks.push(current.trim());
        chunks.push(piece.slice(i, i + max).trim());
      }
      return;
    }
    current += piece;
  };
  for (const s of sentences) push(s);
  if (current.trim()) chunks.push(current.trim());
  return chunks.filter(Boolean);
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Microsoft Edge neural voices over WebSocket (no key, no quota). This is
// the same public "read aloud" service the Edge browser uses. Voices are
// distinct per gender, so a male pick really sounds male even when the
// Workers AI daily quota is exhausted. Any failure returns null and the
// caller falls through to the older providers.
const EDGE_VOICES = {
  female: "en-US-AvaNeural",
  male: "en-US-AndrewNeural",
};

async function edgeTts(text, gender, timeoutMs = 20000) {
  const voice = EDGE_VOICES[gender] || EDGE_VOICES.female;
  // The service rejects plain handshakes (403) unless the request carries
  // the Edge extension origin and a time-derived Sec-MS-GEC token:
  // SHA-256 over (windows 100ns ticks rounded to 5 min + trusted token).
  const winTicks = Math.floor(Date.now() / 1000 + 11644473600);
  const rounded = winTicks - (winTicks % 300);
  const hashInput = `${Math.round(rounded * 1e9 / 100)}6A5AA1D4EAFF4E9FB37E23D68491D6F4`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(hashInput)
  );
  const gec = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const connectionId = crypto.randomUUID();
  const url =
    `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4` +
    `&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=1-130.0.2849.68&ConnectionId=${connectionId}`;
  const resp = await fetch(url, {
    headers: {
      Upgrade: "websocket",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      Pragma: "no-cache",
      "Cache-Control": "no-cache",
    },
  });
  const ws = resp.webSocket;
  if (!ws) throw new Error(`edge_ws_${resp.status}`);
  ws.accept();
  const audio = [];
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("edge_tts_timeout")), timeoutMs);
    ws.addEventListener("message", (event) => {
      const data = event.data;
      if (typeof data === "string") {
        if (data.includes("Path:turn.end")) {
          clearTimeout(timer);
          resolve();
        }
        return;
      }
      const bytes = new Uint8Array(data);
      if (bytes.length < 2) return;
      const headerLen = (bytes[0] << 8) | bytes[1];
      const header = new TextDecoder().decode(bytes.slice(2, 2 + headerLen));
      if (header.includes("Path:audio")) audio.push(bytes.slice(2 + headerLen));
    });
    ws.addEventListener("close", () => {
      clearTimeout(timer);
      reject(new Error("edge_tts_closed"));
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("edge_tts_error"));
    });
  });
  const ts = new Date().toUTCString();
  ws.send(
    `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
      `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`
  );
  const requestId = crypto.randomUUID().replace(/-/g, "");
  const ssml =
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${voice}'><prosody rate='+0%' pitch='+0Hz'>${escapeXml(text)}</prosody></voice></speak>`;
  ws.send(
    `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n${ssml}`
  );
  await done;
  try {
    ws.close();
  } catch {
    // already closed
  }
  return audio.length ? concatBytes(audio) : null;
}

async function handleTts(env, body) {
  const text = String(body.text || "").trim().slice(0, 2000);
  if (!text) return json({ error: "text_required" }, 400);
  // The app sends voice as "male"/"female"; named OpenAI voices still work.
  const gender =
    body.voice === "female" ? "female" : body.voice === "male" ? "male" : null;
  const namedOpenAi = !gender && TTS_VOICES.includes(body.voice) ? body.voice : null;
  const cacheVoice = gender || namedOpenAi || "female";
  const cacheKey = ttsCacheKey(cacheVoice, text);
  const cached = await readKvBytes(env, cacheKey);
  if (cached) return binaryResponse(cached, "audio/mpeg");

  // 1) Preferred path when a key exists: OpenAI neural voices.
  if (env.OPENAI_API_KEY) {
    const voice =
      gender === "female"
        ? "nova"
        : gender === "male"
          ? "onyx"
          : namedOpenAi || "alloy";
    const model = env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts";
    try {
      const upstream = await fetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({ model, voice, input: text, response_format: "mp3" }),
      });
      if (upstream.ok) {
        const bytes = new Uint8Array(await upstream.arrayBuffer());
        if (bytes.length) {
          await writeKvBytes(env, cacheKey, bytes);
          return binaryResponse(bytes, "audio/mpeg");
        }
      } else {
        console.log(
          "openai tts failed:",
          upstream.status,
          (await upstream.text()).slice(0, 200)
        );
      }
    } catch (e) {
      console.log("openai tts failed:", String(e?.message || e).slice(0, 200));
    }
  }

  // 2) Groq Orpheus neural TTS — reuses the existing GROQ_API_KEY and does
  // not touch the Workers AI daily quota. Distinct expressive personas:
  // hannah/diana/autumn are female, austin/daniel/troy are male. (This is
  // why a male selection used to come back female: Aura hit the daily
  // Workers AI quota and every request fell through to Google Translate's
  // single robotic voice.)
  if (env.GROQ_API_KEY) {
    const isMale = gender === "male" || namedOpenAi === "onyx" || namedOpenAi === "echo";
    const voice = isMale
      ? env.GROQ_TTS_VOICE_MALE || "daniel"
      : env.GROQ_TTS_VOICE_FEMALE || "hannah";
    const model = env.GROQ_TTS_MODEL || "canopylabs/orpheus-v1-english";
    try {
      const parts = [];
      let ok = true;
      // Orpheus caps input at 200 characters per request.
      for (const chunk of chunkText(text, 190)) {
        let upstream = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          upstream = await fetch("https://api.groq.com/openai/v1/audio/speech", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${env.GROQ_API_KEY}`,
            },
            body: JSON.stringify({
              model,
              input: chunk,
              voice,
              response_format: "mp3",
            }),
          });
          if (upstream.ok || (upstream.status !== 429 && upstream.status < 500)) break;
          await new Promise((r) => setTimeout(r, 1200));
        }
        if (!upstream || !upstream.ok) {
          const detail = upstream ? (await upstream.text()).slice(0, 200) : "no response";
          console.log("groq tts failed:", upstream?.status, detail);
          ok = false;
          break;
        }
        const part = new Uint8Array(await upstream.arrayBuffer());
        if (!part.length) {
          ok = false;
          break;
        }
        parts.push(part);
      }
      if (ok && parts.length) {
        const bytes = concatBytes(parts);
        await writeKvBytes(env, cacheKey, bytes);
        return binaryResponse(bytes, "audio/mpeg");
      }
    } catch (e) {
      console.log("groq tts failed:", String(e?.message || e).slice(0, 200));
    }
  }

  // 3) Microsoft Edge neural voices (no key, no quota) - keeps the
  // Workers AI daily Neurons free for images.
  try {
    const bytes = await edgeTts(text, gender === "male" || namedOpenAi === "onyx" || namedOpenAi === "echo" ? "male" : "female");
    if (bytes?.length) {
      await writeKvBytes(env, cacheKey, bytes);
      return binaryResponse(bytes, "audio/mpeg");
    }
  } catch (e) {
    console.log("edge tts failed:", String(e?.message || e).slice(0, 200));
  }

  // 4) Workers AI Deepgram Aura (still consumes the daily Neurons quota).
  // Aura-2's "thalia" is female; Aura-1 with an explicit male speaker is
  // the male fallback (its bare default is not reliably male).
  if (env.AI) {
    try {
      const bytes =
        gender === "male" || namedOpenAi === "onyx" || namedOpenAi === "echo"
          ? await aiRunBytes(env, "@cf/deepgram/aura-1", { text, speaker: "arcas" })
          : await aiRunBytes(env, "@cf/deepgram/aura-2-en", { text, speaker: "thalia" });
      if (bytes?.length) {
        await writeKvBytes(env, cacheKey, bytes);
        return binaryResponse(bytes, "audio/mpeg");
      }
    } catch (e) {
      console.log("aura failed:", gender, String(e?.message || e).slice(0, 300));
    }
  }

  // 5) Last resort: Google Translate TTS, chunked. Single female-leaning,
  // robotic voice; only used when both neural services above are down.
  try {
    const parts = [];
    for (const chunk of chunkText(text)) {
      const url =
        `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en&q=${encodeURIComponent(chunk)}`;
      const upstream = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" },
      });
      if (!upstream.ok) {
        return json({ error: "tts_upstream", status: upstream.status }, 502);
      }
      parts.push(new Uint8Array(await upstream.arrayBuffer()));
    }
    return binaryResponse(concatBytes(parts), "audio/mpeg");
  } catch {
    return json({ error: "tts_upstream", status: 0 }, 502);
  }
}

const IMAGE_SIZES = ["1536x1024", "1024x1024", "1024x1536"];

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// FNV-1a hash for cache keys (prompts are long; KV keys cap at 512 bytes).
function promptHash(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}


async function fetchWithTimeout(url, timeoutMs, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Wikimedia Commons candidates (no key; 1600px thumbs are EXIF-oriented
// and right-sized). Search sometimes answers a "too busy" error payload,
// so retry twice with a short pause.
async function fetchCommonsCandidates(q) {
  const api =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search` +
    `&gsrsearch=${encodeURIComponent(q + " filetype:bitmap")}` +
    `&gsrnamespace=6&gsrlimit=30&prop=imageinfo&iiprop=url%7Csize%7Cmime&iiurlwidth=1600&format=json`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetchWithTimeout(api, 15_000, {
        "User-Agent": "IdeaBox/1.0 (https://github.com/vaibhav202/ideabox; narrated-explainer photos)",
      });
      if (!resp.ok) throw new Error(`commons ${resp.status}`);
      const data = await resp.json();
      if (data.error) throw new Error(`commons: ${data.error.code || "error"}`);
      const pages = Object.values(data.query?.pages || {}).sort(
        (a, b) => (a.index || 0) - (b.index || 0)
      );
      return pages
        .map((pg) => ({ title: pg.title || "", info: pg.imageinfo?.[0] }))
        .filter((pg) => pg.info)
        .filter(
          (pg) =>
            (pg.info.thumburl || pg.info.url) &&
            Number(pg.info.thumbwidth || pg.info.width) >= 600 &&
            Number(pg.info.thumbheight || pg.info.height) >= 400 &&
            (pg.info.mime === "image/jpeg" || pg.info.mime === "image/png")
        )
        .map((pg) => ({
          title: pg.title,
          url: pg.info.thumburl || pg.info.url,
          width: Number(pg.info.thumbwidth || pg.info.width),
          height: Number(pg.info.thumbheight || pg.info.height),
        }));
    } catch {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 700));
    }
  }
  return [];
}

// Relevance gates for scraped photos: a candidate must share a real
// keyword with its Commons title and must not be a logo / screenshot /
// diagram / poster etc. (unless the shot itself asks for one). Anything
// else is worse than leaving the shot empty — unconstrained scraping
// put a PS2 logo and a browser screenshot into an Interstellar video.
const COMMONS_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "shot", "view", "photo", "image",
  "wide", "close", "detail", "scene", "picture", "of", "a", "an", "in",
  "on", "at", "to", "by", "up",
]);
const COMMONS_BANNED = new Set([
  "logo", "screenshot", "poster", "cover", "diagram", "chart", "graph",
  "map", "flag", "emblem", "sign", "sticker", "icon", "button", "label",
  "drawing", "illustration", "painting", "sketch", "advertisement",
  "banner", "flyer", "text", "lettering",
]);

function commonsWords(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/^file:/, "")
    .replace(/\.[a-z0-9]+$/, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// Last-resort real photo matched to the shot's keywords. Only used when
// generation is unavailable (quota exhausted / fallbacks down).
async function fetchCommonsPhoto(query, size) {
  const sig = [
    ...new Set(
      commonsWords(String(query || "").replace(/[,—|]+/g, " ")).filter(
        (w) => w.length >= 3 && !COMMONS_STOPWORDS.has(w)
      )
    ),
  ].slice(0, 8);
  if (!sig.length) return null;
  const wantPortrait = size === "1024x1536";
  const attempts = [
    `"${sig.join(" ")}"`,
    sig.join(" "),
    sig.slice(0, 3).join(" "),
    sig.slice(0, 2).join(" "),
  ].filter((q, i, arr) => q && arr.indexOf(q) === i);
  const bannedActive = [...COMMONS_BANNED].filter((w) => !sig.includes(w));
  const minRes = (c) =>
    wantPortrait
      ? c.width >= 512 && c.height >= 1024
      : c.width >= 1024 && c.height >= 512;
  const ratio = (r) => (wantPortrait ? r.height / r.width : r.width / r.height);
  const fitBucket = (r) => {
    const v = ratio(r);
    return wantPortrait ? (v >= 1.3 ? 0 : v >= 1.0 ? 1 : 2) : v >= 1.0 ? 0 : 1;
  };
  for (const q of attempts) {
    const candidates = await fetchCommonsCandidates(q);
    const usable = candidates
      .filter(minRes)
      .map((c) => {
        const titleWords = commonsWords(c.title);
        const banned = titleWords.some((w) => bannedActive.includes(w));
        const score = sig.filter((w) =>
          titleWords.some((tw) => tw === w || tw.startsWith(w))
        ).length;
        return { ...c, banned, score };
      })
      .filter((c) => !c.banned && c.score >= 1)
      .sort(
        (a, b) =>
          b.score - a.score ||
          fitBucket(a) - fitBucket(b) ||
          b.width * b.height - a.width * a.height
      );
    for (const candidate of usable.slice(0, 3)) {
      try {
        const img = await fetchWithTimeout(candidate.url, 15_000, {
          "User-Agent": "IdeaBox/1.0 (narrated-explainer image search)",
        });
        if (!img.ok) continue;
        const contentType = img.headers.get("Content-Type") || "";
        if (contentType !== "image/jpeg" && contentType !== "image/png") continue;
        return binaryResponse(await img.arrayBuffer(), contentType);
      } catch {
        continue;
      }
    }
  }
  return null;
}

const SVG_ART = {
  cinematic: {
    mood:
      "Moody cinematic poster illustration: dramatic night lighting, deep shadows, bold readable silhouettes, high contrast, one warm glowing accent against cool slate blues.",
    colors:
      "night navy #232946 (base/darkest), slate blue #3D4A6B (environment midtone), amber #D9A441 (warm light/accent), warm cream #EFE6D5 (brightest highlights), burnt umber #7A4A2B (earth/prop accent)",
  },
  documentary: {
    mood:
      "Warm editorial explainer illustration: natural daylight, clear separation between layers, believable calm scene, approachable simplified figures, gentle contrast.",
    colors:
      "deep forest #2E3B2E (base/darkest), sage green #8A9A5B (environment midtone), ochre #B5762E (warm accent), parchment #E8DFC8 (brightest highlights), dark umber #4A3226 (earth/prop accent)",
  },
  graphic: {
    mood:
      "Bold modern geometric illustration: confident flat color blocks, strong diagonal or radial composition, playful contrast, simplified iconic objects, generous negative space.",
    colors:
      "indigo #232946 (base/darkest), violet #6750A4 (midtone/accent), sky blue #A1CDE1 (cool accent), cream #EFE6D5 (brightest highlights), amber #D9A441 (warm accent)",
  },
};

// Reference illustrations embedded in the SVG system prompt. They are the
// quality/layering benchmark the script model imitates (fresh subjects and
// layouts are requested explicitly so scenes do not clone these).
const SVG_EXAMPLE_LANDSCAPE = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#232946"/>
      <stop offset="1" stop-color="#3D4A6B"/>
    </linearGradient>
  </defs>
  <rect width="1280" height="720" fill="#232946"/>
  <rect width="1280" height="470" fill="url(#sky)"/>
  <circle cx="990" cy="150" r="118" fill="#EFE6D5" opacity="0.12"/>
  <circle cx="990" cy="150" r="52" fill="#EFE6D5"/>
  <circle cx="976" cy="136" r="11" fill="#D9A441" opacity="0.3"/>
  <circle cx="1008" cy="168" r="8" fill="#D9A441" opacity="0.25"/>
  <circle cx="150" cy="110" r="3" fill="#EFE6D5" opacity="0.75"/>
  <circle cx="320" cy="70" r="2" fill="#EFE6D5" opacity="0.6"/>
  <circle cx="560" cy="128" r="3" fill="#EFE6D5" opacity="0.7"/>
  <circle cx="760" cy="78" r="2" fill="#EFE6D5" opacity="0.65"/>
  <circle cx="1140" cy="90" r="2" fill="#EFE6D5" opacity="0.55"/>
  <polygon points="0,470 180,432 360,450 540,418 760,452 1000,434 1280,468 1280,520 0,520" fill="#3D4A6B"/>
  <rect y="470" width="1280" height="250" fill="#232946"/>
  <polygon points="0,470 1280,470 1280,492 0,492" fill="#3D4A6B" opacity="0.75"/>
  <polygon points="320,182 1280,80 1280,260" fill="#EFE6D5" opacity="0.12"/>
  <polygon points="320,196 1280,250 1280,330" fill="#D9A441" opacity="0.1"/>
  <polygon points="0,468 120,450 250,430 400,440 520,472 560,560 610,720 0,720" fill="#3D4A6B"/>
  <polygon points="0,520 140,500 320,520 430,584 490,720 0,720" fill="#232946"/>
  <polygon points="0,610 200,566 360,600 500,720 0,720" fill="#7A4A2B" opacity="0.3"/>
  <polygon points="250,430 320,430 302,240 268,240" fill="#EFE6D5"/>
  <polygon points="285,430 320,430 302,240 285,240" fill="#3D4A6B"/>
  <polygon points="258,330 311,330 308,300 261,300" fill="#D9A441"/>
  <rect x="256" y="226" width="58" height="16" rx="4" fill="#D9A441"/>
  <rect x="266" y="180" width="38" height="50" fill="#232946"/>
  <rect x="271" y="185" width="16" height="40" fill="#D9A441"/>
  <polygon points="256,180 322,180 289,140" fill="#3D4A6B"/>
  <rect x="276" y="390" width="20" height="40" rx="10" fill="#232946"/>
  <rect x="279" y="392" width="14" height="18" rx="7" fill="#D9A441"/>
  <polygon points="810,552 990,552 962,584 838,584" fill="#232946"/>
  <rect x="898" y="428" width="6" height="128" fill="#EFE6D5"/>
  <polygon points="904,438 966,544 904,544" fill="#EFE6D5"/>
  <polygon points="898,454 856,544 898,544" fill="#D9A441"/>
  <path d="M70 590 Q165 574 260 590 T450 590" fill="none" stroke="#EFE6D5" stroke-width="5" stroke-linecap="round" opacity="0.28"/>
  <path d="M560 612 Q640 600 720 612 T880 612" fill="none" stroke="#EFE6D5" stroke-width="4" stroke-linecap="round" opacity="0.22"/>
  <path d="M620 560 Q700 548 780 560" fill="none" stroke="#EFE6D5" stroke-width="4" stroke-linecap="round" opacity="0.2"/>
  <polygon points="1030,720 1080,616 1150,566 1230,590 1280,556 1280,720" fill="#232946"/>
  <polygon points="1110,720 1160,648 1220,628 1280,660 1280,720" fill="#3D4A6B"/>
  <polygon points="1082,614 1150,566 1178,598 1118,638" fill="#D9A441" opacity="0.2"/>
  <path d="M1016 632 Q1062 618 1110 632" fill="none" stroke="#EFE6D5" stroke-width="6" stroke-linecap="round" opacity="0.45"/>
  <path d="M1010 664 Q1060 650 1112 664" fill="none" stroke="#EFE6D5" stroke-width="5" stroke-linecap="round" opacity="0.32"/>
</svg>`;

const SVG_EXAMPLE_PORTRAIT = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="1280" viewBox="0 0 720 1280">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#232946"/>
      <stop offset="1" stop-color="#3D4A6B"/>
    </linearGradient>
  </defs>
  <rect width="720" height="1280" fill="#232946"/>
  <rect width="720" height="900" fill="url(#sky)"/>
  <circle cx="460" cy="330" r="190" fill="#EFE6D5" opacity="0.12"/>
  <circle cx="460" cy="330" r="130" fill="#EFE6D5"/>
  <circle cx="410" cy="290" r="24" fill="#D9A441" opacity="0.25"/>
  <circle cx="505" cy="368" r="16" fill="#D9A441" opacity="0.22"/>
  <circle cx="110" cy="140" r="4" fill="#EFE6D5" opacity="0.7"/>
  <circle cx="270" cy="90" r="3" fill="#EFE6D5" opacity="0.6"/>
  <circle cx="620" cy="170" r="4" fill="#EFE6D5" opacity="0.65"/>
  <circle cx="560" cy="620" r="3" fill="#EFE6D5" opacity="0.5"/>
  <polygon points="0,900 150,790 300,840 430,750 590,820 720,770 720,1040 0,1040" fill="#3D4A6B"/>
  <polygon points="0,980 200,900 380,950 560,880 720,930 720,1280 0,1280" fill="#232946"/>
  <ellipse cx="260" cy="955" rx="190" ry="40" fill="#7A4A2B" opacity="0.4"/>
  <polygon points="250,690 430,690 430,900 250,900" fill="#EFE6D5"/>
  <polygon points="340,690 430,690 430,900 340,900" fill="#3D4A6B"/>
  <path d="M230 700 A110 110 0 0 1 450 700 Z" fill="#EFE6D5"/>
  <path d="M340 700 A110 110 0 0 1 450 700 Z" fill="#3D4A6B"/>
  <rect x="330" y="610" width="20" height="90" fill="#232946"/>
  <rect x="333" y="616" width="14" height="78" fill="#D9A441"/>
  <rect x="246" y="690" width="188" height="18" rx="6" fill="#D9A441"/>
  <rect x="300" y="860" width="64" height="40" rx="6" fill="#232946"/>
  <polygon points="335,616 720,470 720,590" fill="#EFE6D5" opacity="0.12"/>
  <polygon points="335,616 720,640 720,710" fill="#D9A441" opacity="0.1"/>
  <circle cx="560" cy="870" r="28" fill="#232946"/>
  <path d="M512 1030 C520 940 540 900 560 898 C582 900 602 940 608 1030 Z" fill="#232946"/>
  <path d="M548 930 C552 900 568 896 576 918 L568 1010 L544 1010 Z" fill="#3D4A6B"/>
  <path d="M500 1120 Q540 1090 580 1110" fill="none" stroke="#EFE6D5" stroke-width="5" stroke-linecap="round" opacity="0.3"/>
  <polygon points="0,1280 0,1080 140,1120 230,1280" fill="#3D4A6B"/>
  <polygon points="720,1280 720,1060 600,1120 540,1280" fill="#3D4A6B"/>
</svg>`;

function svgSystemPrompt(style, orientation) {
  const [vw, vh] = orientation === "portrait" ? [720, 1280] : [1280, 720];
  const art = SVG_ART[style] || SVG_ART.cinematic;
  const example =
    orientation === "portrait" ? SVG_EXAMPLE_PORTRAIT : SVG_EXAMPLE_LANDSCAPE;
  const heroPlacement =
    orientation === "portrait"
      ? "the hero fills 30-45% of the width and 25-40% of the height, placed around x=0.5 of the canvas or on a vertical third, with the horizon/ground between y=62% and y=78%"
      : "the hero fills 30-50% of the height and 18-35% of the width, placed on a vertical third (centered near x=33% or x=67% of the canvas), with the horizon/ground between y=58% and y=72%";
  return `You are a senior editorial vector illustrator. Turn the scene brief into ONE polished flat-vector SVG illustration for a narrated video frame.

OUTPUT FORMAT
- Reply with ONLY the SVG document. First character is "<"; it starts with <svg ...> and ends with </svg>. No markdown fences, no XML prolog, no commentary, no HTML comments.
- Root element exactly: <svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}" viewBox="0 0 ${vw} ${vh}">.
- Allowed elements ONLY: rect, circle, ellipse, polygon, polyline, line, path, g, defs, linearGradient, radialGradient, stop. Forbidden: text, tspan, style, script, filter, mask, clipPath, pattern, image, use, symbol, marker, CSS classes, external references.
- Put fill, stroke, stroke-width, stroke-linecap, stroke-linejoin and opacity directly on each shape. Use fill="none" on open stroked lines. No transform attributes; place shapes at their final coordinates. Close every tag and balance every group. Coordinates and points must be plain finite numbers inside the canvas.
- NEVER draw letters, words, numbers, equations, signs, logos, UI, or watermarks. If the brief mentions a formula, map, screen, headline, comment or sign, suggest it with abstract blocks, curves, grids and dots only.
- NEVER draw facial features. Depict people as bold silhouettes, backs, or simple side profiles built from hair/head, neck, shoulders, coat and arms. For close-up face briefs, instead show a back view, a shadowed profile, hands, or an object that carries the emotion.

ART DIRECTION (${style})
${art.mood}
Palette: use ONLY these colors: ${art.colors}. Pure black #000000 is allowed only as a low-opacity shadow (opacity 0.2 or less). No other colors, no white. Keep fills opaque except star dots, soft glows/shadows, light beams and water sheen (opacity 0.1 to 0.45).

COMPOSITION (paint back to front, 22-34 shapes total)
1. Base: one full-canvas rect in the darkest palette color.
2. Sky/atmosphere: one rect covering the upper 55-75% of the frame filled with one 2-stop linearGradient (darkest color to a slightly lighter or warmer color near the horizon). Optionally add one large light source (circle) with ONE faint glow circle around it.
3. Environment: 3-5 large solid shapes establishing the place (horizon, hills, sea, skyline, interior wall/floor/window). Keep them close to the base and midtone values so the hero stands out.
4. Hero subject: 1-3 large unmistakable shapes/props/figures that directly illustrate the scene brief. ${heroPlacement}. Give the hero clear value contrast against the backdrop: a cream or amber fill, or a dark silhouette outlined by a cream/amber rim-light shape.
5. Foreground framing: 2-4 dark shapes anchored to the bottom and/or side edges (rocks, railing, console, plants, slope) overlapping the scene to create depth.
6. Purposeful details: 3-6 deliberate accents (windows, reflections, ripples, beams, ropes, leaves, star dots radius 2-5). Keep every non-star shape at least 10 units across.
7. Avoid visual noise: NO stray dots, random tiny strokes, texture marks, film grain, patterns, stacked near-identical ellipses, lens-flare stacks, scribbles, empty floating blobs, or a translucent rect over the whole canvas after the scene is drawn. Every shape must be large enough to read at phone size and must serve the scene.

VALUE STRUCTURE (this is what makes it read as a finished illustration)
- The background stays in the darkest two palette colors. The hero must pop: give at least one hero shape the brightest palette color (cream, or amber for glowing objects) with an area of at least 6% of the canvas, plus one rim-light or glow shape behind it.
- Fill the frame: the scene (environment or foreground) must reach all four edges; never leave a large empty dark void covering more than 25% of the canvas.
- No picture frames: never draw a bordered rectangle, screen, TV, window or panel that contains the whole subject. Draw the place itself, edge to edge.
- No dimming overlays: never place a translucent rectangle over the finished scene to "tint" it.

Before replying, mentally check: exact root attributes, 22-34 closed shapes, palette respected, hero clearly readable, no letters/numbers, no faces.

REFERENCE EXAMPLE (quality and layering benchmark ONLY - do not copy its lighthouse, boat, moon, observatory, figure, palette arrangement or coordinates; invent a fresh composition for the scene brief):
${example}`;
}

// Strip markdown/reasoning wrappers and anything that is not drawing SVG
// (text, CSS, scripts, comments) before parsing.
function stripSvgNoise(text) {
  let s = String(text || "")
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/^\s*```[a-zA-Z]*\s*/i, "")
    .replace(/```\s*$/i, "");
  const start = s.search(/<svg\b/i);
  if (start < 0) return "";
  s = s.slice(start);
  s = s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<text\b[\s\S]*?<\/text>/gi, "")
    .replace(/<tspan\b[\s\S]*?<\/tspan>/gi, "")
    .replace(/<text\b[^>]*\/>/gi, "")
    .replace(/\sclass\s*=\s*("[^"]*"|'[^']*')/gi, "");
  return s;
}

const SVG_EMPTY_TAGS = new Set([
  "rect",
  "circle",
  "ellipse",
  "polygon",
  "polyline",
  "line",
  "path",
  "stop",
]);

// Repair/balance inner SVG markup: self-close empty primitives, escape
// stray ampersands and close any truncated or mismatched containers so
// usvg's strict XML parser always receives one well-formed tree.
function balanceSvgInner(inner) {
  const EMPTY = "rect|circle|ellipse|polygon|polyline|line|path|stop";
  inner = inner.replace(/&(?!#\d+;|#x[0-9a-f]+;|[a-z][a-z0-9]+;)/gi, "&amp;");
  inner = inner.replace(
    new RegExp(`<(${EMPTY})\\b([^>]*?)(?<!/)>\\s*</\\1>`, "gi"),
    "<$1$2/>"
  );
  inner = inner.replace(
    new RegExp(`<(${EMPTY})\\b([^>]*?)(?<!/)>`, "gi"),
    "<$1$2/>"
  );
  const tagRe = /<(\/?)([a-zA-Z][\w:.-]*)\b([^>]*?)(\/?)>/g;
  const out = [];
  const stack = [];
  let last = 0;
  let m;
  while ((m = tagRe.exec(inner))) {
    out.push(inner.slice(last, m.index));
    last = tagRe.lastIndex;
    const closing = m[1] === "/";
    const rawName = m[2];
    const name = rawName.toLowerCase();
    const attrs = m[3];
    const selfClose = m[4] === "/" || SVG_EMPTY_TAGS.has(name);
    if (closing) {
      const idx = stack.map((e) => e.lower).lastIndexOf(name);
      if (idx >= 0) {
        while (stack.length > idx) {
          const open = stack.pop();
          if (open.lower !== name) out.push(`</${open.raw}>`);
        }
        out.push(`</${rawName}>`);
      }
    } else if (selfClose) {
      out.push(`<${rawName}${attrs}/>`);
    } else {
      out.push(`<${rawName}${attrs}>`);
      stack.push({ raw: rawName, lower: name });
    }
  }
  out.push(inner.slice(last));
  while (stack.length) out.push(`</${stack.pop().raw}>`);
  return out.join("");
}

function normalizeSvgDocument(raw, vw, vh) {
  const s = stripSvgNoise(raw);
  if (!s) return null;
  const rootMatch = s.match(/^<svg\b([^>]*)>/i);
  if (!rootMatch) return null;
  const rootAttrs = rootMatch[1];
  const innerStart = rootMatch[0].length;
  const lower = s.toLowerCase();
  const closeIdx = lower.lastIndexOf("</svg>");
  let inner;
  if (closeIdx > innerStart) {
    inner = s.slice(innerStart, closeIdx);
  } else {
    // Truncated before </svg>: keep everything up to the last closed tag.
    const lastGt = s.lastIndexOf(">");
    if (lastGt <= innerStart) return null;
    inner = s.slice(innerStart, lastGt + 1);
  }
  if (/<(image|foreignobject|iframe|object|embed|video|audio|canvas)\b/i.test(inner)) {
    return null;
  }
  inner = inner.replace(/<\/svg>/gi, "");
  inner = balanceSvgInner(inner);
  if (/(NaN|undefined|Infinity)/i.test(inner)) return null;

  const attrNum = (name) => {
    const m = rootAttrs.match(
      new RegExp(`\\b${name}\\s*=\\s*["']?\\s*([0-9.]+)`, "i")
    );
    return m ? parseFloat(m[1]) : null;
  };
  let vb = null;
  const vbm = rootAttrs.match(/\bviewBox\s*=\s*["']\s*([^"']+)["']/i);
  if (vbm) {
    const nums = vbm[1].trim().split(/[\s,]+/).map(Number);
    if (
      nums.length === 4 &&
      nums.every(Number.isFinite) &&
      nums[2] > 0 &&
      nums[3] > 0
    ) {
      vb = nums;
    }
  }
  if (!vb) {
    const wAttr = attrNum("width");
    const hAttr = attrNum("height");
    vb =
      wAttr && hAttr && wAttr >= 100 && hAttr >= 100
        ? [0, 0, wAttr, hAttr]
        : [0, 0, vw, vh];
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}" ` +
    `viewBox="${vb.join(" ")}" preserveAspectRatio="xMidYMid slice">${inner}</svg>`;
  const shapes = (
    inner.match(/<(rect|circle|ellipse|polygon|polyline|line|path)\b/gi) || []
  ).length;
  if (svg.length < 900 || svg.length > 55000 || shapes < 12) return null;
  // Reject degenerate "art": a wall of near-identical ellipses (bullseye),
  // one repeated primitive, or a nearly monochrome drawing. Better a
  // retry (or an empty shot) than an ugly artifact in the video.
  const typeCounts = {};
  for (const tag of inner.match(
    /<(rect|circle|ellipse|polygon|polyline|line|path)\b/gi
  ) || []) {
    const kind = tag.slice(1).toLowerCase();
    typeCounts[kind] = (typeCounts[kind] || 0) + 1;
  }
  const kinds = Object.keys(typeCounts);
  const rounds = (typeCounts.circle || 0) + (typeCounts.ellipse || 0);
  if (shapes > 70) return null;
  if (kinds.length < 3) return null;
  if (rounds / shapes > 0.6) return null;
  const fills = new Set(
    (inner.match(/fill\s*=\s*"(#[0-9a-fA-F]{3,8})"/gi) || []).map((f) =>
      f.toLowerCase()
    )
  );
  if (fills.size < 3) return null;
  return { svg, shapes };
}

// Generates one flat-vector editorial illustration as raw SVG code from the
// script model. The app rasterizes it on-device (resvg) - this costs Groq
// tokens, not Workers AI Neurons, so it works when the image quota is
// exhausted. Results are KV-cached per prompt/style/orientation.
async function handleSvg(env, body) {
  const prompt = String(body.prompt || "").trim().slice(0, 900);
  if (!prompt) return json({ error: "prompt_required" }, 400);
  if (!env.GROQ_API_KEY) return json({ error: "server_misconfigured" }, 503);
  const orientation = body.orientation === "portrait" ? "portrait" : "landscape";
  const style = normalizeStyle(body.style);
  const [vw, vh] = orientation === "portrait" ? [720, 1280] : [1280, 720];
  const cacheKey = `svg:v4:${promptHash(`${prompt}|${style}|${orientation}`)}`;
  if (env.CACHE) {
    try {
      const hit = await env.CACHE.get(cacheKey);
      if (hit && hit.length > 400) {
        return binaryResponse(hit, "image/svg+xml", {
          "X-IdeaBox-Svg-Model": "cache",
        });
      }
    } catch {
      // cache is best-effort
    }
  }
  const system = svgSystemPrompt(style, orientation);
  const attempts = [
    {
      model: env.SVG_MODEL || undefined,
      user: `Scene brief: ${prompt}\nDraw the finished SVG illustration for this frame now.`,
    },
    {
      model: env.SVG_MODEL || undefined,
      user: `Scene brief: ${prompt}\nDraw one clean, complete SVG illustration (22-30 bold readable shapes, full background, clear hero subject, no stray marks, no letters).`,
    },
  ];
  let lastError = null;
  for (const attempt of attempts) {
    const { text, errorResponse, model } = await groqText(env, {
      system,
      user: attempt.user,
      model: attempt.model,
      maxTokens: 6000,
      temperature: 0.4,
      reasoningEffort: "low",
    });
    if (errorResponse) {
      lastError = errorResponse;
      continue;
    }
    const norm = normalizeSvgDocument(text, vw, vh);
    if (norm) {
      if (env.CACHE) {
        try {
          await env.CACHE.put(cacheKey, norm.svg, {
            expirationTtl: 60 * 60 * 24 * 30,
          });
        } catch {
          // cache is best-effort
        }
      }
      return binaryResponse(norm.svg, "image/svg+xml", {
        "X-IdeaBox-Svg-Model": String(model || "unknown"),
        "X-IdeaBox-Svg-Shapes": String(norm.shapes),
      });
    }
    lastError = json({ error: "svg_invalid" }, 502);
  }
  return lastError || json({ error: "svg_invalid" }, 502);
}

async function handleImage(env, body) {
  let prompt = String(body.prompt || "").trim().slice(0, 1000);
  if (!prompt) return json({ error: "prompt_required" }, 400);
  const size = IMAGE_SIZES.includes(body.size) ? body.size : "1536x1024";
  const orientation = size === "1024x1536" ? "portrait" : "landscape";
  if (!prompt.includes("single full-frame")) {
    prompt += styleSuffix(body.style, orientation);
  }

  // Preferred path when a key exists: OpenAI images.
  if (env.OPENAI_API_KEY) {
    return handleImageOpenAI(env, prompt, size);
  }

  // Workers AI (no key; runs on this Cloudflare account): FLUX schnell.
  // Images are cached by prompt hash in KV: retries, reopened plans and
  // repeated storyboard generations skip the (quota-limited) model call.
  const cacheKey = `img:v1:${promptHash(prompt)}`;
  if (env.CACHE) {
    const hit = await env.CACHE.get(cacheKey, { type: "arrayBuffer" });
    if (hit && hit.byteLength > 0) {
      const bytes = new Uint8Array(hit);
      const ct = bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : "image/png";
      return binaryResponse(bytes, ct);
    }
  }
  let lastAiError = "";
  let quotaExhausted = false;
  if (env.AI) {
    try {
      // The model rejects width/height/seed inputs (schema error 5006);
      // the prompt's framing wording carries the aspect, and consistency
      // comes from repeating the visual language in every prompt.
      // FLUX_STEPS (dashboard var) trades quality for quota: 8 steps costs
      // ~96 Neurons/image, 4 steps ~58 (roughly half the daily burn).
      const parsedSteps = parseInt(env.FLUX_STEPS || "8", 10);
      const steps = Number.isFinite(parsedSteps)
        ? Math.min(8, Math.max(1, parsedSteps))
        : 8;
      const bytes = await aiRunBytes(env, "@cf/black-forest-labs/flux-1-schnell", {
        prompt,
        steps,
      });
      if (bytes?.length) {
        if (env.CACHE) {
          const copy = bytes.slice().buffer;
          await env.CACHE.put(cacheKey, copy, { expirationTtl: 60 * 60 * 24 * 7 });
        }
        const ct = bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : "image/png";
        return binaryResponse(bytes, ct);
      }
    } catch (e) {
      lastAiError = String(e?.message || e).slice(0, 300);
      // Daily free allocation exhausted: still try the free Pollinations
      // fallback below, but remember to report ai_quota if it also fails
      // (instead of a generic upstream error) and to fail fast next time.
      if (/free allocation|neurons/i.test(lastAiError)) {
        quotaExhausted = true;
      }
    }
  }

  // Free path: Pollinations FLUX image generation (no key). Uses the
  // caller's per-video seed when present (same seed across a video's
  // frames helps consistency), else a stable hash of the prompt.
  // Note: Pollinations answers 402 for Cloudflare egress IPs, so this is a
  // last resort only.
  const [width, height] = size.split("x");
  let seed = Number.isFinite(body.seed) ? body.seed : 0;
  if (!Number.isFinite(body.seed)) {
    for (let i = 0; i < prompt.length; i++) seed = (seed * 31 + prompt.charCodeAt(i)) >>> 0;
  }
  const url =
    `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}` +
    `?width=${width}&height=${height}&model=flux&nologo=true&seed=${seed % 100000}`;
  // Two attempts: Pollinations intermittently 402s from datacenter egress,
  // and a short pause often clears it.
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const upstream = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" },
        signal: controller.signal,
      });
      if (upstream.ok) {
        const contentType = upstream.headers.get("Content-Type") || "image/jpeg";
        if (contentType.startsWith("image/")) {
          return binaryResponse(await upstream.arrayBuffer(), contentType);
        }
      }
    } catch {
      // fall through to retry / final error below
    } finally {
      clearTimeout(timer);
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
  }
  // Explicit photo mode only (the app's last-resort fallback after SVG):
  // a real Commons photo matched to the shot's keywords.
  if (body.source === "photo") {
    const photo = await fetchCommonsPhoto(body.query || prompt, size);
    if (photo) return photo;
  }
  if (quotaExhausted) return json({ error: "ai_quota" }, 503);
  return json({ error: "image_upstream", status: 502, detail: lastAiError }, 502);
}

// Workers AI image/speech models return a byte stream; normalize to bytes.
async function aiRunBytes(env, model, inputs) {
  const out = await env.AI.run(model, inputs);
  if (!out) return null;
  if (out instanceof ReadableStream) {
    return new Uint8Array(await new Response(out).arrayBuffer());
  }
  if (out instanceof ArrayBuffer) return new Uint8Array(out);
  if (ArrayBuffer.isView(out)) {
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
  if (typeof out === "object") {
    // Some image models answer { image: "<base64>" } instead of a stream.
    const candidate = out.image || out.audio || out.output?.image || out.output?.audio;
    if (typeof candidate === "string" && candidate.length > 100) {
      const b64 = candidate.startsWith("data:") ? candidate.split(",")[1] : candidate;
      return base64ToBytes(b64.replace(/\s/g, ""));
    }
    throw new Error(`ai_run_shape:${Object.keys(out).join(",")}`);
  }
  return null;
}

async function handleImageOpenAI(env, prompt, size) {
  const model = env.OPENAI_IMAGE_MODEL || "gpt-image-1";
  const upstream = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({ model, prompt, size, n: 1 }),
  });
  if (!upstream.ok) {
    const detail = (await upstream.text()).slice(0, 300);
    return json({ error: "image_upstream", status: upstream.status, detail }, 502);
  }
  const data = await upstream.json();
  const first = data.data?.[0] || {};
  if (first.b64_json) return binaryResponse(base64ToBytes(first.b64_json), "image/png");
  if (first.url) {
    const img = await fetch(first.url);
    if (!img.ok) return json({ error: "image_upstream", status: img.status }, 502);
    return binaryResponse(await img.arrayBuffer(), "image/png");
  }
  return json({ error: "image_upstream", status: 502, detail: "no image in response" }, 502);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return json({}, 204);
    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "ideabox-api" });
    }
    if (
      request.method !== "POST" ||
      !["/generate", "/search", "/nudge", "/plan", "/scenes", "/tts", "/image", "/svg"].includes(
        url.pathname
      )
    ) {
      return json({ error: "not_found" }, 404);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const isMedia = ["/tts", "/image", "/svg"].includes(url.pathname);
    if (rateLimited(ip, isMedia ? 30 : 10, isMedia ? "media" : "text")) {
      return json({ error: "rate_limited" }, 429);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "bad_json" }, 400);
    }

    if (url.pathname === "/search") return handleSearch(env, body);
    if (url.pathname === "/nudge") return handleNudge(env, body);
    if (url.pathname === "/plan") return handlePlan(env, body);
    if (url.pathname === "/scenes") return handleScenes(env, body);
    if (url.pathname === "/tts") return handleTts(env, body);
    if (url.pathname === "/image") return handleImage(env, body);
    if (url.pathname === "/svg") return handleSvg(env, body);
    return handleGenerate(env, body);
  },
};
