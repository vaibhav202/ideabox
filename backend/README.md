# IdeaBox backend (generation proxy)

A Cloudflare Worker that combines YouTube Data API search with Groq's open-weight model. It returns five original ideas grounded in real video references, then drafts an optional plan. API keys stay in Worker secrets. Search results are KV-cached for 24 hours; one uncached topic search costs 100 YouTube quota units. Plan generation can fall back to a built-in template; finding ideas requires internet and a YouTube key.

## API

`POST /search`

```json
{ "topic": "Interstellar" }
```

The Worker fetches relevant YouTube snippets and thumbnails, then returns
five original ideas. Reference videos are labeled as inspiration and are
not copied into the generated title.

```json
{
  "topic": "Interstellar", "type": "topic", "source": "youtube",
  "angles": [
    { "kind": "Wormhole Mechanics Explained",
      "title": "How Interstellar Portrays Wormholes: Science vs. Cinema",
      "reason": "Explores the physics behind the film’s wormhole.",
      "sourceTitle": "Interstellar Main Theme…",
      "channelTitle": "Cinémavore",
      "thumbnail": "https://i.ytimg.com/vi/…/hqdefault.jpg" }
  ],
  "model": "openai/gpt-oss-20b"
}
```

Errors: `youtube_quota` (503, daily budget used up), `no_results` (404),
`server_misconfigured` (503, `YOUTUBE_API_KEY` or `GROQ_API_KEY` missing).

`POST /nudge`

```json
{ "title": "…", "nudge": "more mysterious", "topic": "Yellow" }
```

Response: `{ "title": "…rewritten…", "source": "ai", "model": "…" }`.

`POST /plan`

```json
{ "topic": "Interstellar", "type": "topic",
  "angle": "Wormhole Mechanics Explained", "title": "…chosen idea title…",
  "sourceTitle": "…the video used as inspiration…" }
```

Response:

```json
{
  "hook": "…spoken opening, first 15 seconds…",
  "outline": ["…beat 1…", "…beat 2…"],
  "description": "…",
  "hashtags": ["#…"],
  "source": "ai", "model": "…"
}
```

`POST /scenes` (narrated explainer script)

```json
{ "topic": "…", "title": "…chosen idea…",
  "hook": "…opening hook…", "outline": ["…beat 1…", "…beat 2…"],
  "orientation": "landscape" }
```

Response: `{ "scenes": [{ "narration": "…spoken line…", "caption": "…on-screen text…", "imagePrompt": "…" }], "visualBible": "…", "source": "ai", "model": "…" }`.
`visualBible` is a one-sentence description of the consistent recurring subject, wardrobe, setting and lighting for the whole video. The Worker injects it into every `imagePrompt` plus a photorealistic style suffix (cinematic still, no text in image; composition wording follows `orientation`) so frames look like one continuous shoot.

`POST /tts` — `{ "text": "…", "voice": "male"|"female"|"alloy" }` → `audio/mpeg` bytes (Deepgram Aura neural voices by default).
`POST /image` — `{ "prompt": "…", "size": "1536x1024"|"1024x1536", "seed": 123 }` → image bytes (JPEG or PNG). The shared per-video `seed` helps frame consistency on seed-aware fallbacks.

No API key is required for either: by default they run on Cloudflare
Workers AI on the same account (FLUX schnell for images, Deepgram Aura for
speech, within the free daily allocation), falling back to Google
Translate TTS (chunked at 180 chars) and Pollinations. Setting the
`OPENAI_API_KEY` secret switches both to OpenAI (`gpt-4o-mini-tts` /
`gpt-image-1`; override names with `OPENAI_TTS_MODEL` /
`OPENAI_IMAGE_MODEL`).

`GET /` returns a health check.

## Deploy (one time)

1. Create a free Groq account and an API key: https://console.groq.com
2. Create a free Google Cloud project and a **YouTube Data API v3** key:
   https://console.cloud.google.com → APIs & Services → Library →
   enable "YouTube Data API v3", then Credentials → Create credentials →
   API key (restrict it to YouTube Data API v3).
3. Create a free Cloudflare account, then from this folder:
   ```sh
   npm install
   npx wrangler login
   npx wrangler secret put GROQ_API_KEY      # paste the Groq key
   npx wrangler secret put YOUTUBE_API_KEY   # paste the YouTube key
   ```
4. (Optional, recommended) enable the response cache:
   ```sh
   npx wrangler kv namespace create CACHE
   ```
   Paste the printed namespace id into `wrangler.toml` (uncomment the
   `[[kv_namespaces]]` block).
5. Deploy:
   ```sh
   npx wrangler deploy
   ```
   Wrangler prints your URL, e.g. `https://ideabox-api.<account>.workers.dev`.

## Point the app at it

Build the app with the backend URL baked in (compile-time env var):

```sh
IDEABOX_BACKEND_URL=https://ideabox-api.<account>.workers.dev cargo build
IDEABOX_BACKEND_URL=https://ideabox-api.<account>.workers.dev cargo apk2 build --lib --target aarch64-linux-android
```

Without the variable the app uses the built-in template generator.

Local development: `npx wrangler dev` (add `GROQ_API_KEY` via
`.dev.vars`), then build the app with
`IDEABOX_BACKEND_URL=http://localhost:8787`.

## Model / quota notes

Default model chain starts with `openai/gpt-oss-20b` (open weights) on
Groq's free plan. Note `llama-3.1-8b-instant` became Enterprise-only and
returns 404 on free keys. Free-tier limits are per-model and change over
time (check the Groq dashboard "Limits" page); each generation is ~600
tokens, and the KV cache means repeat topics cost nothing. `GROQ_MODEL`
accepts a comma-separated fallback chain (e.g.
`openai/gpt-oss-20b,qwen/qwen3.8-27b`) so a second model's quota covers
when the first is exhausted. If every model fails, the app transparently
falls back to templates for that request.
