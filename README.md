# IdeaBox

IdeaBox helps creators find one good YouTube idea without making them configure a workflow. Type a topic; get five original video ideas, grounded by real YouTube references. Choose one if it clicks, optionally adjust the title, and build a plan only when you're ready. Your saved ideas are kept in a simple Library list.

## Features

- **Five original ideas** — each card has a fresh title, a short explanation of why it might interest viewers, and a real YouTube thumbnail clearly labeled as inspiration.
- **Choose only if you want to** — select an idea, optionally open “Adjust the title,” then build its plan. No required angle, tone, mood, or category setup.
- **Plan when ready** — the plan starts with the title, 15-second hook, and short outline. Description and hashtags are optional details; outline beats can be ticked off as you work. Edits save automatically.
- **Simple Library** — saved ideas persist on-device in a straightforward list. Tap any item to continue. Edit mode selects individually or all at once for deletion.
- **Narrated explainer** — build a storyboard from a plan: voice-over, shot illustrations, then an MP4 with karaoke captions, an opening hook, an end card, `.srt` subtitles and an upload pack. Composition runs on-device (Android MediaCodec, desktop ffmpeg).
- **AI-assisted, server-side** — idea and plan generation run on a hosted open-weight model behind a Cloudflare Worker proxy. Plan generation can fall back to a built-in starter plan when the provider is unavailable.
- **Material 3, adaptive** — one Rust/Slint codebase for desktop and Android. Compact screens get bottom navigation; expanded screens get a navigation rail and a live YouTube preview pane. Follows the system light/dark setting, uses Android Monet dynamic color when available, and typesets in Roboto Flex.
- **Private by design** — the model API key never ships in the app. It lives only as a Worker secret; the client talks to the proxy over HTTPS.

## Architecture

```
Slint/Rust app ──HTTPS──▶ Cloudflare Worker ──▶ YouTube Data API
                                    └───────▶ Groq (open-weight model)
      └── plan request failure ──▶ built-in template plan
```

Getting new ideas needs an internet connection and the YouTube API. If plan generation is unavailable, the app can still make a starter plan locally.

The worker searches YouTube for reference videos, then asks the model for five distinct original ideas grounded in those references. It returns the generated title, a short viewer-focused rationale, and a real thumbnail/source label for each card. Reference titles are context only—the model is instructed not to copy them. Search results are cached for 24 hours; one fresh search costs 100 YouTube Data API quota units. Choosing an idea calls `/plan` for the hook, outline, description, and hashtags. The app performs network work on background threads and saves plans locally as JSON.

`POST /search` request:

```json
{ "topic": "Interstellar" }
```

Response (abbreviated):

```json
{
  "angles": [
    { "kind": "Wormhole Mechanics Explained",
      "title": "How Interstellar Portrays Wormholes: Science vs. Cinema",
      "reason": "Explores the physics behind the film’s wormhole.",
      "sourceTitle": "Interstellar Main Theme…",
      "channelTitle": "Cinémavore",
      "thumbnail": "https://i.ytimg.com/vi/…/hqdefault.jpg" }
  ],
  "source": "youtube", "model": "openai/gpt-oss-20b"
}
```

`POST /plan` request: `{ "topic": "Interstellar", "title": "…", "angle": "Wormhole Mechanics Explained", "sourceTitle": "…" }`.
It returns `{ "hook": "…", "outline": ["…"], "description": "…", "hashtags": ["#…"] }`.

## Project layout

| Path | What |
| --- | --- |
| `src/lib.rs` | Host logic: generation, remote fetch + retries, template fallback, clipboard |
| `ui/app.slint` | Adaptive app shell: topic prompt, idea cards, optional plan, saved ideas |
| `ui/components.slint` | Material 3 components (buttons, chips, cards, navigation…) |
| `ui/theme.slint` | Tonal Spot semantic colors, Monet seed derivation, icons |
| `ui/assets/` | IdeaBox logo SVGs, icon glyphs, embedded Roboto Flex fonts |
| `backend/` | Cloudflare Worker proxy (`src/index.js`) — see `backend/README.md` |
| `MILESTONES.md` | Append-only project history, M1 → M4.6 |
| `screenshots/` | On-device verification captures |

## Build

Prerequisites: Rust **1.100.1** (pinned via `rust-toolchain.toml`); for Android also the Android SDK, NDK 30, and JDK 21, plus [`cargo-apk2`](https://crates.io/crates/cargo-apk2).

> The backend URL is **compile-time**: without `IDEABOX_BACKEND_URL` baked in, topic search reports that search needs a backend; plan generation can still create a local starter plan.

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
npx wrangler secret put GROQ_API_KEY      # Groq API key, server-side only
npx wrangler secret put YOUTUBE_API_KEY   # YouTube Data API v3 key
npx wrangler deploy
```

Optional: bind a KV namespace as `CACHE` to cache generations per topic for 7 days (strongly recommended before wider testing — free-tier quota is per-model). Details in [`backend/README.md`](backend/README.md).

## Configuration

| Variable | Where | Purpose |
| --- | --- | --- |
| `IDEABOX_BACKEND_URL` | app build env (compile-time) | Worker base URL; unset = templates only |
| `GROQ_API_KEY` | Worker secret | Groq API key (never in the app) |
| `GROQ_MODEL` | Worker var | Model id, or comma-separated fallback chain (default `openai/gpt-oss-20b`) |

## Known limitations

**What the video is (and isn't).** IdeaBox produces a *narrated explainer*: still illustrations animated with eased zoom/pan, hard cuts between scenes, short dissolves inside a scene, karaoke-style captions, an opening hook and an end card, exported as MP4 with normalized loudness plus `.srt` subtitles and an upload pack. It is **not** text-to-video, motion video, or lip-sync.

**Quality is variable and quota-bound.** Shot imagery comes from AI image generation when the free Workers AI quota allows, then flat-vector SVG illustrations rasterized on-device, then relevance-gated Wikimedia photos. An off-topic shot is left empty rather than filled with a wrong image, and any shot can be regenerated. Narration quality depends on the reachable text-to-speech provider — on the free tier it can fall back to a single robotic voice, and a requested male voice isn't guaranteed on that fallback. Background music is off by default (an optional quiet bed exists).

**Expect rough edges: the models are free, not frontier.** Every AI step runs on free-tier open-weight models (GPT-OSS/Qwen for text and SVG, FLUX schnell for images, Deepgram Aura for speech) rather than frontier models. Ideas can be generic, SVG illustrations can be crude or miss the scene, photo fallbacks can be loosely related, and narration can sound flat. Anything weak can be regenerated, but treat the output as a demo-quality draft, not studio polish.

**Rendering is local.** Video is composed on the device (Android MediaCodec/MediaMuxer, desktop ffmpeg), so a full storyboard + render takes a few minutes on a phone and the app must stay open while it runs.

## Status

Beta. The free Groq tier allows roughly 100 requests/day/model, which covers personal testing; binding the KV cache multiplies that. The Android build is debug-signed for now; signed release builds and store packaging are next.
