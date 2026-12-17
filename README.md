# IdeaBox

IdeaBox turns a song or film title into a publishable YouTube video plan. Type a topic and it immediately shows three angles drawn from real YouTube results — **Proven**, **Rising**, **Untried** — as feed-style cards with thumbnails. Pick one, nudge its title, and IdeaBox drafts the working plan: a 15-second opening hook, a tick-off outline, a description, and hashtags. Plans live on a board — Idea → Scripting → Ready → Posted — so there's always a reason to come back.

![Angle cards on Android](screenshots/android-phase2-2.png)

## Features

- **Start from real videos** — searching a topic returns three angle cards derived from actual YouTube results (most-viewed = Proven, fastest-growing = Rising, newest different voice = Untried), each with its real thumbnail, title, channel, and view stats.
- **Pick and nudge** — tap a card to make it yours, then rewrite its title with one tap ("Shorter", "More mysterious"…) or free text.
- **Make the plan** — the pick becomes a working plan: opening hook for the first 15 seconds, a short outline you tick off as you shoot, description, and hashtags. Everything is editable in place and saved automatically.
- **A board that brings you back** — plans persist on-device and live on the Library board across Idea / Scripting / Ready / Posted columns; tap any card to reopen its plan.
- **AI with offline fallback** — generation runs on a hosted open-weight model behind a Cloudflare Worker proxy. Offline or provider busy? The app retries, then falls back to built-in templates and says so in plain language. Results are labelled `• AI` / `• Templates`.
- **Mood is the creative direction** — the artwork on the Create screen is a control, not decoration: tap it to cycle *Space mystery / Golden hour / Neon city*. The mood is sent to the model and visibly shapes the copy.
- **Material 3, adaptive** — one Rust/Slint codebase for desktop and Android. Compact screens get bottom navigation; expanded screens get a navigation rail and a live YouTube preview pane. Follows the system light/dark setting, uses Android Monet dynamic color when available, and typesets in Roboto Flex.
- **Private by design** — the model API key never ships in the app. It lives only as a Worker secret; the client talks to the proxy over HTTPS.

## Architecture

```
Slint/Rust app ──HTTPS──▶ Cloudflare Worker ──HTTPS──▶ Groq (open-weight model)
      │
      └── offline / provider failure ──▶ built-in template generator
```

The worker validates input, rate-limits per IP, calls the model with a strict JSON schema, and sanitizes the output (title lengths, hashtag format). The app generates on a background thread with retries (0.8s / 2s backoff, 12s timeout) and applies results without blocking the UI. It also accepts the legacy single-package response shape, so older deployments keep working.

`POST /generate`

```json
// request
{ "topic": "Yellow", "type": "song", "angle": "explainer", "mood": "space mystery" }

// response
{ "sets": [
    { "tone": "Creative",   "title": "…", "description": "…", "hashtags": ["#…"] },
    { "tone": "Formal",     "title": "…", "description": "…", "hashtags": ["#…"] },
    { "tone": "Expressive", "title": "…", "description": "…", "hashtags": ["#…"] },
    { "tone": "Curious",    "title": "…", "description": "…", "hashtags": ["#…"] },
    { "tone": "Analytical", "title": "…", "description": "…", "hashtags": ["#…"] }
  ],
  "source": "ai", "model": "openai/gpt-oss-20b" }
```

## Project layout

| Path | What |
| --- | --- |
| `src/lib.rs` | Host logic: generation, remote fetch + retries, template fallback, clipboard |
| `ui/app.slint` | Adaptive app shell: Create, Results (tone list), Library, History, preview pane |
| `ui/components.slint` | Material 3 components (buttons, chips, cards, navigation…) |
| `ui/theme.slint` | Tonal Spot semantic colors, Monet seed derivation, icons |
| `ui/assets/` | IdeaBox logo SVGs, icon glyphs, embedded Roboto Flex fonts |
| `backend/` | Cloudflare Worker proxy (`src/index.js`) — see `backend/README.md` |
| `MILESTONES.md` | Append-only project history, M1 → M4.6 |
| `screenshots/` | On-device verification captures |

## Build

Prerequisites: Rust **1.100.1** (pinned via `rust-toolchain.toml`); for Android also the Android SDK, NDK 30, and JDK 21, plus [`cargo-apk2`](https://crates.io/crates/cargo-apk2).

> The backend URL is **compile-time**: without `IDEABOX_BACKEND_URL` baked in, the app silently uses templates only.

### Desktop

```bash
cargo build                        # templates only
IDEABOX_BACKEND_URL=https://ideabox-api.<your-subdomain>.workers.dev \
  cargo build                      # with live AI backend
./target/debug/idea-machine
```

### Android

```bash
export ANDROID_HOME=$HOME/Android/Sdk
export ANDROID_NDK_ROOT=$HOME/Android/Sdk/ndk/30.0.16248370
export JAVA_HOME=$(dirname $(dirname $(readlink -f $(which java))))

IDEABOX_BACKEND_URL=https://ideabox-api.<your-subdomain>.workers.dev \
  cargo apk2 build --lib --target aarch64-linux-android

android run --apks=target/debug/apk/idea-machine.apk
```

### Backend (Cloudflare Worker)

```bash
cd backend
npx wrangler secret put GROQ_API_KEY   # your Groq API key, server-side only
npx wrangler deploy
```

Optional: bind a KV namespace as `CACHE` to cache generations per topic for 7 days (strongly recommended before wider testing — free-tier quota is per-model). Details in [`backend/README.md`](backend/README.md).

## Configuration

| Variable | Where | Purpose |
| --- | --- | --- |
| `IDEABOX_BACKEND_URL` | app build env (compile-time) | Worker base URL; unset = templates only |
| `GROQ_API_KEY` | Worker secret | Groq API key (never in the app) |
| `GROQ_MODEL` | Worker var | Model id, or comma-separated fallback chain (default `openai/gpt-oss-20b`) |

## Status

Beta. The free Groq tier allows roughly 100 requests/day/model, which covers personal testing; binding the KV cache multiplies that. Signed release builds and store packaging are next.
