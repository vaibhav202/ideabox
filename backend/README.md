# IdeaBox backend (generation proxy)

A tiny Cloudflare Worker that fronts a hosted open-weight model on Groq
and the YouTube Data API. The app never talks to either directly — API
keys live only in the worker's secrets, responses are cached per
(topic, type, …), and a loose per-IP rate limit guards abuse. Any
generation failure falls back to the app's built-in template generator,
so the app always works offline too.

## API

`POST /generate`

```json
{ "topic": "Interstellar", "type": "film", "angle": "explainer" }
```

Response:

```json
{
  "titles": ["...", "...", "..."],
  "description": "...",
  "hashtags": ["#Interstellar", "..."],
  "source": "ai" | "cache"
}
```

`POST /search`

```json
{ "topic": "Yellow", "type": "song" }
```

Response: the three derived angle cards for the topic, each backed by a
real YouTube video (search costs 100 quota units; results cached 24h).

```json
{
  "topic": "Yellow", "type": "song", "source": "youtube",
  "angles": [
    { "kind": "proven",  "videoId": "…", "title": "…", "channelTitle": "…",
      "thumbnail": "https://i.ytimg.com/vi/…/mqdefault.jpg",
      "views": 1234567, "viewsPerDay": 4321, "publishedAt": "2020-01-01T00:00:00Z" },
    { "kind": "rising",  "…": "…" },
    { "kind": "untried", "…": "…" }
  ]
}
```

Kinds: `proven` = most views, `rising` = best views/day, `untried` =
newest remaining video from a different channel. Errors:
`youtube_quota` (503, daily budget used up), `no_results` (404),
`server_misconfigured` (503, `YOUTUBE_API_KEY` secret not set).

`POST /nudge`

```json
{ "title": "…", "nudge": "more mysterious", "topic": "Yellow" }
```

Response: `{ "title": "…rewritten…", "source": "ai", "model": "…" }`.

`POST /plan`

```json
{ "topic": "Yellow", "type": "song", "angle": "explainer",
  "mood": "space mystery", "title": "…chosen title…",
  "angleKind": "proven", "sourceTitle": "…the video it came from…" }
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
3. (Optional, recommended) enable the response cache:
   ```sh
   npx wrangler kv namespace create CACHE
   ```
   Paste the printed namespace id into `wrangler.toml` (uncomment the
   `[[kv_namespaces]]` block).
4. Deploy:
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
