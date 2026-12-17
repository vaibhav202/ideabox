// IdeaBox generation proxy (Cloudflare Worker).
//
// POST /generate { topic, type: "song"|"film", angle: "explainer"|"review"|"theory" }
//   -> { titles: string[3], description, hashtags: string[] }
// GET / -> health check
//
// The Groq API key lives only in the GROQ_API_KEY secret; clients never see
// it. Responses are cached in KV (when bound) for 7 days per
// (type, angle, topic). A loose per-IP rate limit guards abuse.

const SYSTEM_PROMPT = `You write YouTube video packages. Given a topic (a song or a film), its kind, a video angle, and a mood, respond with ONLY a JSON object (no markdown fences, no commentary) with exactly one key:
- "sets": array of exactly 5 packages, one for each tone in this order: Creative, Formal, Expressive, Curious, Analytical. Each package is an object with:
  - "tone": the tone name exactly as listed.
  - "title": one compelling YouTube title string, at most 100 characters, plain sentence case, no ALL CAPS, no emojis, no clickbait deception.
  - "description": one string, 2-4 sentences of plain text (no markdown, no links, no timestamps), spoiler-aware teaser style, under 600 characters, matching the tone.
  - "hashtags": 4-6 strings, each starting with # followed by CamelCase words (letters/digits/underscore only, no spaces).
Tone guide — Creative: fresh, imaginative hooks. Formal: clear, structured, explanatory. Expressive: emotional, personal resonance. Curious: mystery and open questions. Analytical: craft, structure and subtext breakdowns. Keep every set consistent with the requested mood.`;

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return json({}, 204);
    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "ideabox-api" });
    }
    if (request.method !== "POST" || url.pathname !== "/generate") {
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

    // Comma-separated fallback chain (each model has its own free quota).
    const models = (env.GROQ_MODEL || "openai/gpt-oss-20b")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let data = null;
    let lastStatus = 0;
    let lastDetail = "";
    let model = models[0];
    for (const candidate of models) {
      const upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.GROQ_API_KEY}`,
        },
        body: JSON.stringify({
          model: candidate,
          temperature: 0.8,
          max_tokens: 3000,
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "video_package",
              strict: true,
              schema: {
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
              },
            },
          },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: `Topic: ${topic}\nKind: ${type}\nVideo angle: ${angle}\nMood: ${mood}\nWrite the packages now.`,
            },
          ],
        }),
      });
      lastStatus = upstream.status;
      if (upstream.ok) {
        data = await upstream.json();
        model = candidate;
        break;
      }
      lastDetail = (await upstream.text()).slice(0, 300);
    }
    if (!data) {
      return json({ error: "upstream", status: lastStatus, detail: lastDetail }, 502);
    }
    let parsed;
    try {
      parsed = JSON.parse(data.choices?.[0]?.message?.content || "{}");
    } catch {
      return json({ error: "bad_upstream_json" }, 502);
    }
    const pkg = sanitize(parsed);
    if (!pkg) return json({ error: "invalid_package" }, 502);

    if (env.CACHE) {
      await env.CACHE.put(cacheKey, JSON.stringify(pkg), {
        expirationTtl: 60 * 60 * 24 * 7,
      });
    }
    return json({ ...pkg, source: "ai", model });
  },
};
