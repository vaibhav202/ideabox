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
// POST /scenes  { topic, title, hook, outline: string[], orientation? }
//   -> { scenes: [{ narration, caption, imagePrompt, searchQuery }],
//        source, model }
//        Scene-by-scene script for a narrated explainer. imagePrompt is
//        already style-locked server-side (flat vector, no text in image);
//        searchQuery drives real-photo lookup in /image.
// POST /tts     { text, voice?: "male"|"female"|named } -> audio/mpeg bytes
// POST /image   { prompt, size?, source?: "photo"|"illustration", query? }
//        -> image bytes. Photo mode searches Openverse (free, no key)
//        first and falls back to generated illustrations.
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

// One Groq chat call with strict JSON schema. Returns { data, model } or
// { errorResponse } shaped like the /generate error contract.
async function groqChat(env, { system, user, schemaName, schema, maxTokens }) {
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
        temperature: 0.8,
        max_tokens: maxTokens,
        response_format: {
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

// Every illustration prompt gets this suffix server-side so frames share one
// look regardless of what the script model writes: flat vector explainer
// art in the app's violet family, and crucially no text baked into the
// image (captions are composited later). The composition phrase follows
// the orientation the user picked (Workers AI FLUX ignores width/height
// inputs, so the wording carries the aspect).
const IMAGE_STYLE_BASE =
  " Flat vector explainer illustration, clean rounded shapes, deep violet and lavender palette with warm amber accents, soft shadows,";
function imageStyleSuffix(orientation) {
  const composition =
    orientation === "portrait" ? " vertical 9:16 composition," : " wide 16:9 composition,";
  return (
    IMAGE_STYLE_BASE +
    composition +
    " no text, no letters, no words, no watermark, no people close-ups."
  );
}

const SCENES_PROMPT = `You write the scene-by-scene script for a short narrated explainer video (NotebookLM-style: illustrations + voice-over, one illustration per scene). Given the topic, chosen title, opening hook, and outline beats, respond with ONLY a JSON object (no markdown fences, no commentary) with exactly one key:
- "scenes": 5 to 8 scenes in publish order. Each scene is an object with:
  - "narration": the spoken voice-over for this scene, 18-32 words, written to be read aloud. The first scene must speak the hook (adapted, not copied word-for-word if clumsy aloud). Later scenes follow the outline beats in order; the last scene lands the payoff and a gentle call to action. Plain sentences, no markdown, no stage directions like "[music]".
  - "caption": short on-screen text for this scene, at most 8 words.
  - "imagePrompt": one vivid prompt describing the single illustration for this scene (subject, setting, mood). Describe the picture only — the visual style is appended separately, so do not repeat style words.
  - "searchQuery": 3-6 concrete keywords for finding a real photograph of this scene (nouns, people, places, objects — no style words, no abstract concepts like "mystery").`;

const SCENES_SCHEMA = {
  type: "object",
  properties: {
    scenes: {
      type: "array",
      minItems: 5,
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          narration: { type: "string" },
          caption: { type: "string" },
          imagePrompt: { type: "string" },
          searchQuery: { type: "string" },
        },
        required: ["narration", "caption", "imagePrompt", "searchQuery"],
        additionalProperties: false,
      },
    },
  },
  required: ["scenes"],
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
  if (!topic || !title) return json({ error: "topic_and_title_required" }, 400);
  if (!env.GROQ_API_KEY) return json({ error: "server_misconfigured" }, 503);

  const cacheKey =
    `scenes:v2:${orientation}:${title.toLowerCase()}:${outline.join("|").toLowerCase().slice(0, 200)}`;
  if (env.CACHE) {
    const hit = await env.CACHE.get(cacheKey, { type: "json" });
    if (hit) return json({ ...hit, source: "cache" });
  }

  const { parsed, model, errorResponse } = await groqChat(env, {
    system: SCENES_PROMPT,
    user: `Topic: ${topic}\nChosen title: ${title}\nOpening hook: ${hook}\nOutline beats:\n${outline.map((s, i) => `${i + 1}. ${s}`).join("\n")}\nWrite the scene script now.`,
    schemaName: "scene_script",
    schema: SCENES_SCHEMA,
    maxTokens: 2000,
  });
  if (errorResponse) return errorResponse;

  const clean = (v, max) => String(v || "").trim().slice(0, max);
  const suffix = imageStyleSuffix(orientation);
  const scenes = (Array.isArray(parsed.scenes) ? parsed.scenes : [])
    .map((s) => {
      const narration = clean(s.narration, 800);
      const caption = clean(s.caption, 80);
      let imagePrompt = clean(s.imagePrompt, 500);
      if (!narration || !imagePrompt) return null;
      if (!imagePrompt.includes("Flat vector explainer illustration")) {
        imagePrompt += suffix;
      }
      // Fall back to the first words of the illustration prompt when the
      // model omits a usable photo query (e.g. older cached payloads).
      const searchQuery =
        clean(s.searchQuery, 80) ||
        imagePrompt.replace(/flat vector explainer illustration.*/i, "").trim().slice(0, 80);
      return { narration, caption, imagePrompt, searchQuery };
    })
    .filter(Boolean)
    .slice(0, 8);
  if (scenes.length < 3) return json({ error: "invalid_scenes" }, 502);

  const payload = { scenes, model };
  if (env.CACHE) {
    await env.CACHE.put(cacheKey, JSON.stringify(payload), {
      expirationTtl: 60 * 60 * 24 * 7,
    });
  }
  return json({ ...payload, source: "ai" });
}

function binaryResponse(bytes, contentType) {
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

const TTS_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer"];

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

async function handleTts(env, body) {
  const text = String(body.text || "").trim().slice(0, 2000);
  if (!text) return json({ error: "text_required" }, 400);
  // The app sends voice as "male"/"female"; named OpenAI voices still work.
  const gender =
    body.voice === "female" ? "female" : body.voice === "male" ? "male" : null;

  // Preferred path when a key exists: OpenAI neural voices.
  if (env.OPENAI_API_KEY) {
    const voice =
      gender === "female"
        ? "nova"
        : gender === "male"
          ? "onyx"
          : TTS_VOICES.includes(body.voice)
            ? body.voice
            : "alloy";
    const model = env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts";
    const upstream = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({ model, voice, input: text, response_format: "mp3" }),
    });
    if (!upstream.ok) {
      const detail = (await upstream.text()).slice(0, 300);
      return json({ error: "tts_upstream", status: upstream.status, detail }, 502);
    }
    return binaryResponse(await upstream.arrayBuffer(), "audio/mpeg");
  }

  // Workers AI (no key; runs on this Cloudflare account): Deepgram Aura.
  // Aura-2 takes named speakers (Thalia is female); Aura-1's default voice
  // is male. A rejected speaker falls through to the Google path below.
  if (env.AI) {
    try {
      const bytes =
        gender === "female"
          ? await aiRunBytes(env, "@cf/deepgram/aura-2-en", {
              text,
              speaker: "aura-2-thalia-en",
            })
          : await aiRunBytes(env, "@cf/deepgram/aura-1", { text });
      if (bytes?.length) return binaryResponse(bytes, "audio/mpeg");
    } catch {}
  }

  // Free path: Google Translate TTS, chunked. Single default voice (the
  // female-leaning Google voice), so a male request that reaches this path
  // still comes back in that voice rather than failing.
  try {
    const parts = [];
    let total = 0;
    for (const chunk of chunkText(text)) {
      const url =
        `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en&q=${encodeURIComponent(chunk)}`;
      const upstream = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" },
      });
      if (!upstream.ok) {
        return json({ error: "tts_upstream", status: upstream.status }, 502);
      }
      const buf = new Uint8Array(await upstream.arrayBuffer());
      parts.push(buf);
      total += buf.length;
    }
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.length;
    }
    return binaryResponse(joined, "audio/mpeg");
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

async function fetchWithTimeout(url, timeoutMs, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Real-photo mode: Openverse (free, no key) searches CC-licensed images
// from Flickr/Wikimedia/etc. Picks the first large-enough JPEG/PNG whose
// orientation matches the requested size; the app center-crops exact
// aspect after download (PNG/JPEG only — the Rust `image` crate has no
// WebP decoder compiled in). Returns a Response or null (caller falls
// back to generated illustrations).
// Wikimedia Commons search: no key needed, hotlinkable images via the
// imageinfo API. Candidates use 1600px thumbnails (thumburl) rather than
// originals: far smaller downloads, and Wikimedia thumbs have EXIF
// orientation already applied (bare originals come back sideways when
// the camera stored them rotated). Returns [{ url, width, height }] in
// relevance order. Search intermittently answers a 200 "too busy" error
// payload, so retry twice before giving up on the query.
async function fetchCommonsCandidates(q) {
  const api =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search` +
    `&gsrsearch=${encodeURIComponent(q + " filetype:bitmap")}` +
    `&gsrnamespace=6&gsrlimit=20&prop=imageinfo&iiprop=url%7Csize%7Cmime&iiurlwidth=1600&format=json`;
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
        .map((p) => p.imageinfo?.[0])
        .filter(Boolean)
        .filter(
          (i) =>
            (i.thumburl || i.url) &&
            Number(i.thumbwidth || i.width) >= 600 &&
            Number(i.thumbheight || i.height) >= 400 &&
            (i.mime === "image/jpeg" || i.mime === "image/png")
        )
        .map((i) => ({
          url: i.thumburl || i.url,
          width: Number(i.thumbwidth || i.width),
          height: Number(i.thumbheight || i.height),
        }));
    } catch {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 700));
    }
  }
  return [];
}

async function fetchOpenversePhoto(query, size) {
  // Openverse treats the query as a phrase: comma-separated keyword lists
  // ("cast iron skillet, rusty pan, …") return zero results, so normalize
  // commas to spaces and progressively shorten on empty results.
  const words = String(query || "")
    .replace(/[,\u2014|]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 120);
  if (!words.length) return null;
  const wantPortrait = size === "1024x1536";
  // Attempt order: full keyword list, then the first comma segment as its
  // own phrase (the most distinctive noun phrase — "cast iron skillet"
  // finds actual skillets where bare "cast iron" finds brackets), then
  // progressively shorter prefixes.
  const firstSegment = String(query || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)[0];
  const attempts = [
    words.join(" "),
    firstSegment,
    words.slice(0, 3).join(" "),
    words.slice(0, 2).join(" "),
  ].filter((q, i, arr) => q && arr.indexOf(q) === i);
  let usable = [];
  for (const q of attempts) {
    // Primary: Wikimedia Commons (no key, generous limits, hotlinkable).
    usable = await fetchCommonsCandidates(q);
    if (usable.length) break;
    // Secondary: Openverse. Its anonymous tier answers 429 from
    // Cloudflare's shared egress IPs, so this is best-effort only.
    const searchUrl =
      `https://api.openverse.org/v1/images/?q=${encodeURIComponent(q)}` +
      `&license_type=all&size=large&page_size=15`;
    try {
      const resp = await fetchWithTimeout(searchUrl, 15_000, {
        "User-Agent": "IdeaBox/1.0 (narrated-explainer image search)",
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      usable = (Array.isArray(data.results) ? data.results : []).filter((r) => {
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        return w >= 600 && h >= 400;
      });
      if (usable.length) break;
    } catch {
      continue;
    }
  }
  if (!usable.length) return null;
  usable = usable.filter((r) => {
    const url = String(r.url || "");
    return url && !/\.(gif|webp|svg|avif)(\?.*)?$/i.test(url);
  });
  if (!usable.length) return null;
  // Prefer sources already near the target aspect (less center-crop loss),
  // then anything oriented the right way, then the rest.
  const ratio = (r) => {
    const w = Number(r.width) || 1;
    const h = Number(r.height) || 1;
    return wantPortrait ? h / w : w / h;
  };
  const results = [
    ...usable.filter((r) => ratio(r) >= 1.3),
    ...usable.filter((r) => ratio(r) >= 1.0 && ratio(r) < 1.3),
    ...usable.filter((r) => ratio(r) < 1.0),
  ];
  for (const candidate of results.slice(0, 4)) {
    try {
      const img = await fetchWithTimeout(candidate.url, 20_000, {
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
  return null;
}

async function handleImage(env, body) {
  let prompt = String(body.prompt || "").trim().slice(0, 1000);
  if (!prompt) return json({ error: "prompt_required" }, 400);
  const size = IMAGE_SIZES.includes(body.size) ? body.size : "1536x1024";
  const orientation = size === "1024x1536" ? "portrait" : "landscape";
  if (!prompt.includes("Flat vector explainer illustration")) {
    prompt += imageStyleSuffix(orientation);
  }

  // Photo mode first when the user picked real photos; AI generation is
  // the fallback when search finds nothing usable.
  if (body.source === "photo") {
    const photo = await fetchOpenversePhoto(body.query || prompt, size);
    if (photo) return photo;
  }

  // Preferred path when a key exists: OpenAI images.
  if (env.OPENAI_API_KEY) {
    return handleImageOpenAI(env, prompt, size);
  }

  // Workers AI (no key; runs on this Cloudflare account): FLUX schnell.
  let lastAiError = "";
  if (env.AI) {
    try {
      // This model rejects width/height inputs (schema error 5006); the
      // prompt's "wide 16:9 composition" wording carries the aspect.
      const bytes = await aiRunBytes(env, "@cf/black-forest-labs/flux-1-schnell", { prompt });
      if (bytes?.length) {
        const ct = bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : "image/png";
        return binaryResponse(bytes, ct);
      }
    } catch (e) {
      lastAiError = String(e?.message || e).slice(0, 300);
    }
  }

  // Free path: Pollinations FLUX image generation (no key). The seed is a
  // stable hash of the prompt so retries of the same scene look the same.
  // Note: Pollinations answers 402 for Cloudflare egress IPs, so this is a
  // last resort only.
  const [width, height] = size.split("x");
  let seed = 0;
  for (let i = 0; i < prompt.length; i++) seed = (seed * 31 + prompt.charCodeAt(i)) >>> 0;
  const url =
    `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}` +
    `?width=${width}&height=${height}&model=flux&nologo=true&seed=${seed % 100000}`;
  let upstream;
  try {
    upstream = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" },
    });
  } catch {
    return json({ error: "image_upstream", status: 0, detail: lastAiError }, 502);
  }
  if (!upstream.ok) {
    return json({ error: "image_upstream", status: upstream.status, detail: lastAiError }, 502);
  }
  const contentType = upstream.headers.get("Content-Type") || "image/jpeg";
  if (!contentType.startsWith("image/")) {
    return json({ error: "image_upstream", status: 502, detail: lastAiError || contentType }, 502);
  }
  return binaryResponse(await upstream.arrayBuffer(), contentType);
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
      !["/generate", "/search", "/nudge", "/plan", "/scenes", "/tts", "/image"].includes(
        url.pathname
      )
    ) {
      return json({ error: "not_found" }, 404);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const isMedia = url.pathname === "/tts" || url.pathname === "/image";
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
    return handleGenerate(env, body);
  },
};
