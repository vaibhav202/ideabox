# IdeaBox backend (generation proxy)

A tiny Cloudflare Worker that fronts a hosted open-weight model on Groq.
The app never talks to Groq directly — the API key lives only in the
worker's secrets, responses are cached per (topic, type, angle), and a
loose per-IP rate limit guards abuse. Any failure falls back to the app's
built-in template generator, so the app always works offline too.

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

`GET /` returns a health check.

## Deploy (one time)

1. Create a free Groq account and an API key: https://console.groq.com
2. Create a free Cloudflare account, then from this folder:
   ```sh
   npm install
   npx wrangler login
   npx wrangler secret put GROQ_API_KEY   # paste the Groq key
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
