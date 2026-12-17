// IdeaBox API proxy (Cloudflare Worker).
//
// POST /generate { topic, type: "song"|"film", angle, mood }
//   -> { sets: [{ tone, title, description, hashtags }], source, model }
// POST /search  { topic, type }
//   -> { topic, type, angles: [{ kind, videoId, title, channelTitle,
//        thumbnail, views, viewsPerDay, publishedAt }], source }
//        Kinds: "proven" (most views), "rising" (best views/day),
//        "untried" (newest from a different channel).
// POST /nudge   { title, nudge, topic? }
//   -> { title, source, model }   (rewrites one title per instruction)
// POST /plan    { topic, type, angle, mood, title, angleKind?, sourceTitle? }
//   -> { hook, outline: string[], description, hashtags, source, model }
// GET / -> health check
//
// Keys live only in worker secrets (GROQ_API_KEY, YOUTUBE_API_KEY); clients
// never see them. Responses are cached in KV (when bound). A loose per-IP
// rate limit guards abuse. YouTube search costs 100 quota units/call, so
// /search results are cached for 24h per (type, topic).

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

// Best-effort per-isolate rate limiter: 10 generations/minute/IP.
const buckets = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  let b = buckets.get(ip);
  if (!b || now - b.start > windowMs) {
    b = { start: now, count: 0 };
    buckets.set(ip, b);
  }
  b.count += 1;
  return b.count > 10;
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

async function handleSearch(env, body) {
  const topic = String(body.topic || "").trim().slice(0, 80);
  const type = body.type === "song" ? "song" : "film";
  if (!topic) return json({ error: "topic_required" }, 400);
  if (!env.YOUTUBE_API_KEY) return json({ error: "server_misconfigured" }, 503);

  const cacheKey = `search:v1:${type}:${topic.toLowerCase()}`;
  if (env.CACHE) {
    const hit = await env.CACHE.get(cacheKey, { type: "json" });
    if (hit) return json({ ...hit, source: "cache" });
  }

  // search.list costs 100 quota units; videos.list (statistics) costs 1.
  const q = encodeURIComponent(topic + (type === "song" ? " song" : " film"));
  // Default relevance order: ranking by views happens below over the
  // statistics, so "proven" means most-viewed among on-topic results.
  const sResp = await fetch(
    `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=20&q=${q}&key=${env.YOUTUBE_API_KEY}`
  );
  if (!sResp.ok) return youtubeError(sResp);
  const sData = await sResp.json();
  const ids = (sData.items || []).map((i) => i.id && i.id.videoId).filter(Boolean);
  if (!ids.length) return json({ error: "no_results" }, 404);

  const vResp = await fetch(
    `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${ids.join(",")}&key=${env.YOUTUBE_API_KEY}`
  );
  if (!vResp.ok) return youtubeError(vResp);
  const vData = await vResp.json();

  const now = Date.now();
  const vids = (vData.items || [])
    .map((item) => {
      const views = parseInt(item.statistics?.viewCount || "0", 10) || 0;
      const publishedAt = item.snippet?.publishedAt || null;
      const ageDays = publishedAt
        ? Math.max(1, (now - Date.parse(publishedAt)) / 86400000)
        : 365;
      return {
        videoId: item.id,
        title: String(item.snippet?.title || "").trim(),
        channelTitle: String(item.snippet?.channelTitle || "").trim(),
        thumbnail: `https://i.ytimg.com/vi/${item.id}/mqdefault.jpg`,
        views,
        viewsPerDay: Math.round(views / ageDays),
        publishedAt,
      };
    })
    .filter((v) => v.title);
  if (!vids.length) return json({ error: "no_results" }, 404);

  // Angle assignment: proven = most views; rising = best views/day;
  // untried = newest remaining video from a different channel.
  const byViews = [...vids].sort((a, b) => b.views - a.views);
  const byRate = [...vids].sort((a, b) => b.viewsPerDay - a.viewsPerDay);
  const chosen = [];
  const take = (v) => {
    if (v && !chosen.includes(v)) chosen.push(v);
  };
  take(byViews[0]);
  take(byRate.find((v) => !chosen.includes(v)));
  const channels = new Set(chosen.map((v) => v.channelTitle));
  const rest = vids
    .filter((v) => !chosen.includes(v))
    .sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
  take(rest.find((v) => !channels.has(v.channelTitle)) || rest[0]);
  while (chosen.length < 3) take(byViews.find((v) => !chosen.includes(v)));

  const kinds = ["proven", "rising", "untried"];
  const angles = chosen.slice(0, 3).map((v, i) => ({ kind: kinds[i], ...v }));
  const payload = { topic, type, angles };

  if (env.CACHE) {
    await env.CACHE.put(cacheKey, JSON.stringify(payload), {
      expirationTtl: 60 * 60 * 24,
    });
  }
  return json({ ...payload, source: "youtube" });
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
  const type = body.type === "song" ? "song" : "film";
  const angle = ["explainer", "review", "theory"].includes(body.angle)
    ? body.angle
    : "explainer";
  const mood = ["space mystery", "golden hour", "neon city"].includes(body.mood)
    ? body.mood
    : "space mystery";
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return json({}, 204);
    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "ideabox-api" });
    }
    if (
      request.method !== "POST" ||
      !["/generate", "/search", "/nudge", "/plan"].includes(url.pathname)
    ) {
      return json({ error: "not_found" }, 404);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip)) return json({ error: "rate_limited" }, 429);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "bad_json" }, 400);
    }

    if (url.pathname === "/search") return handleSearch(env, body);
    if (url.pathname === "/nudge") return handleNudge(env, body);
    if (url.pathname === "/plan") return handlePlan(env, body);
    return handleGenerate(env, body);
  },
};
