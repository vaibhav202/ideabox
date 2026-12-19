# Project milestones

This file is an append-only set of dated project snapshots. Add a new milestone section for each meaningful checkpoint; preserve earlier entries so later decisions can be compared against what was actually tested.

## 2026-12-16 — M1: Technical baseline verified

### Scope

Establish and test the Rust + Slint Material 3 desktop/Android toolchain before UI implementation. This snapshot records tooling and build validation only; the app's UI, architecture, and feature behavior are not implemented yet.

### Project configuration

- Rust edition: 2024.
- Project MSRV: Rust 1.95, required by the tested Slint 1.19 line.
- Pinned development toolchain: Rust 1.100.1 (`rust-toolchain.toml`).
- Slint dependency: `~1.19.1`, with `backend-android-activity-06` enabled.
- Tested Material component bundle: 1.1.0; it is a separate Slint component library, not a Cargo dependency. Vendor it when UI integration starts.
- Android Rust target: `aarch64-linux-android`.

### Validated environment

- Host: Debian GNU/Linux 13 (Trixie), x86_64, Wayland session.
- Linux build packages installed: `pkg-config`, Fontconfig development files, and Slint's X11 development/runtime packages.
- Android SDK: `~/Android/Sdk`.
- Android platform: 36.1; Build Tools: 36.1.0; CMake: 3.31.6; command-line tools: 24.0.0; Platform Tools: 37.0.3.
- Android NDK: 30.0.16248370.
- JDK: OpenJDK 21.0.13.1.
- Android packager: `cargo-apk2` 1.6.0.
- Connected test device: ARM64 Android 17 (API 37).

### Checks performed

1. The initial application `cargo check --locked` and `cargo build --locked` passed before adding Slint. The `innertube-rs` dependency compiled but was not yet called from application code.
2. After adding the pinned Slint runtime dependency, project `cargo check` passed with Slint resolved to 1.19.1. The unused-dependency warnings are expected at this skeleton stage because application code does not call either dependency yet. `cargo fmt --all -- --check` passed.
3. The official Slint Material Rust template was tested in a scratch directory, not in this project. Slint 1.19.1 / Material 1.1.0 passed desktop `cargo check` and `cargo build`.
4. The template passed `cargo check --target aarch64-linux-android --lib` with Android SDK/NDK/JDK environment variables set.
5. A debug APK was built with `cargo apk2 build --target aarch64-linux-android --lib`, installed on the connected phone, and launched. Android layout inspection showed the test window titled “My Application”.
6. The configured project passed both `cargo check` and `cargo build --locked` with Rust 1.100.1 and Slint 1.19.1 resolved in `Cargo.lock`. The only warnings are the expected unused dependencies while the application remains a skeleton.

### Operational notes and known limits

- `/tmp` is a 7.7 GB tmpfs. An initial Android package build exhausted it while unpacking Slint's prebuilt Skia archive. The retry succeeded after moving the scratch Cargo target directory to `~/.cache/opencode`; keep large build targets off `/tmp`.
- Slint/Skia's Android build expects `ANDROID_NDK` as well as `ANDROID_NDK_ROOT`. The validated values pointed both variables to `~/Android/Sdk/ndk/30.0.16248370`.
- The current project remains a small Rust skeleton. It does not yet include a Slint `.slint` UI, `build.rs`, Android `cdylib` entry point, `cargo-apk2` manifest metadata, or the Material component source bundle. These belong to implementation after the architecture and Penpot stages.
- The InnerTube dependency is present, but its API/policy risk remains a separate architecture decision; this baseline does not validate any live YouTube request.

## 2026-12-16 — M2: First app slice from the Penpot foundation

### Scope

Build the first runnable Slint application using the Penpot mock screens as the UI/UX foundation. The mocks were first brought to the v2 structure (MD3 top app bars with navigation icon buttons, bottom navigation bar on phones, navigation rail on tablet/desktop, Library and History destination screens, light + dark variants of every screen).

### Mock fixes applied

- Floating "Song or film" label: the label rendered behind the text field border (absolute flex child at z-index 0), so the border struck through the text. Fixed by reparenting the label into the field group as a raised overlay with the container-matched fill.
- Top app bar title alignment: Library/History titleLarge sat at x=4 while body titleSmall headings sat at x=16 (Create already aligned at 16). Set those bars' left padding to 16dp so titleLarge and titleSmall share the same vertical guide.

### Implemented

- `ui/theme.slint`: Tonal Spot semantic color tokens with light/dark selection (`Theme.dark`), plus an `Icons` global over 12 SVG assets in `ui/assets/` extracted from the v2 Penpot build paths.
- `ui/components.slint`: MD3 components at mock geometry — icon buttons (48dp), filled/tonal/outlined buttons (40dp default, 56dp for Generate; 24dp horizontal padding, full radius), filter chips, tag chips, segmented Song/Film button, radio indicator, media artwork (gradient + planet/crescent/orbit via rounded rectangles), topic summary card, outlined text field with floating-label notch, title option cards, list items, saved cards, panel card, top app bar (16dp title inset without back button; 56dp after the back button), primary tabs (48dp row, 64x3dp indicator), navigation bar (80dp), navigation rail (80dp + FAB), snackbar.
- `ui/app.slint`: adaptive `AppWindow`. Compact (<600dp): Create form (artwork, segmented control, outlined field, Video angle chips, Generate, recent topics), Results (topic summary, Titles/Description/Tags tabs, selectable title cards, Regenerate / Copy all, snackbar feedback), Library, History, bottom navigation bar. Expanded (>=600dp): navigation rail + Create pane (360dp) + Results pane + YouTube preview pane at >=840dp. Theme toggle on the Create top bar (compact) and at the rail foot (expanded).
- `src/main.rs`: template package generator (three titles with character counts, description, hashtags; Regenerate rotates the template variant) wired through `generate` and `copy-text` callbacks. `build.rs` compiles the UI with `slint-build` (added as a build dependency).

### Verified

- Penpot mocks re-exported and measured after the fixes (label notch, 16dp title guide, dark variants).
- `cargo build` passes with the pinned Rust 1.100.1 toolchain. Note: `/usr/bin` cargo/rustc 1.85 shadows the rustup toolchain on this host; prepend `~/.rustup/toolchains/1.100.1-x86_64-unknown-linux-gnu/bin` to `PATH` (or use `~/.cargo/bin/cargo`). The only warning is the expected unused `innertube-rs` dependency.
- Smoke run: the built binary opens the window and runs the event loop without panicking.

### Known limits / next steps

- Clipboard is stubbed: copy actions show the mock snackbar but do not yet write to the OS clipboard.
- Generation is template-based from the entered topic; `innertube-rs` is not called yet (real topic search/understanding and richer generation are next).
- Text field has no focused-border accent yet; hashtag chips use explicit rows because Slint 1.19 has no flow layout.
- Desktop-first entry point only; Android activity entry wiring remains to be added.

## 2026-12-16 — M2.1: Layout fixes from first app screenshots

### Issues found (user screenshots, desktop expanded layout)

1. Navigation rail destinations spread over the full height with large gaps.
2. Icons beside text pinned to top=0 instead of vertically centered with the text.
3. YouTube preview content vertically centered in its pane instead of directly under the "YouTube preview" header.
4. Library/History list items pooled at the bottom (History sections split apart) instead of sitting under their titleSmall headings.

### Root cause

Fixed-size layout items in Slint rows are top-aligned on the cross axis, and stretchy layout children absorb free space in stretched containers (ScrollView viewports taller than their content, rail column). Concretely: `IconGlyph`/`IconButton`/`RadioIndicator` fixed their box height, so they sat at the row top; `NavDestination` rectangles stretched vertically in the rail column; `VerticalLayout` roots inside ScrollViews distributed/stretched their children instead of hugging the top.

### Fixes

- `IconGlyph`, `IconButton`, `RadioIndicator`: size to content (`horizontal-stretch: 0`) and center the fixed-size glyph/target inside a cross-axis-stretched box via centered inner layouts.
- Card text blocks (`TopicSummaryCard`, `SavedCard`, `ListItemCard`): wrapped in a centered outer layout so headline+meta center against artwork/icons/buttons; preview avatar centered the same way.
- `NavDestination`: `vertical-stretch: 0` (hug 52dp height); rail column and its FAB/theme-toggle rows set to hug/start. Rail items now pack directly under the FAB with only the theme toggle anchored at the foot.
- `alignment: start` on all ScrollView content roots and feature layouts (`CreateForm`, `ResultsContent`, `LibraryContent`, `HistoryContent`, `PreviewPane`, compact/expanded scroll wrappers), so content hugs the top under its heading. Compact Library/History top padding aligned to the mock (0dp; heading directly under the app bar).

### Verified

- `cargo build` passes (only the expected unused `innertube-rs` warning).
- Visual re-verification is pending user screenshots: a `slint-viewer` install was aborted after ~15 minutes (isolated from-scratch compile including the jemalloc C build, holding the cargo cache lock), and no `grim`/viewer is available in this environment. The fixes are build-verified and derived directly from the reported screenshots; final visual confirmation comes from follow-up screenshots of the rail, Library, History, and preview pane.

## 2026-12-16 — M2.2: Icon centering (manual contexts), artwork headline, Outfit + expressive shapes

### Issues found (user screenshots after M2.1)

1. Navigation bar/rail icons (especially History) sat right-of-center in their indicator pills; the FAB `+` sat in the corner instead of centered.
2. Edit/add icon-button glyphs (History top bar, topic summary edit) were off-center the same way.
3. Media artwork headline ("Titles. Story. Reach." / preview topic) was clipped at the card's bottom edge.
4. Overall look too bland; move toward MD3 Expressive, considering the Outfit typeface for headings.

### Root cause

The M2.1 centered `IconGlyph` (stretchy box + inner centering layouts) computes a doubled preferred size in manual-placement contexts (fixed rects in nav indicators, FAB, icon buttons), shifting the glyph ~half its size right/down. In layout rows the same structure worked (cross-axis stretch + centering). The artwork headline clipped because its text layout filled the artwork height starting at y = height-68 and ran past the clip edge.

### Fixes

- `IconGlyph` and `RadioIndicator` restored to exact fixed box sizes (correct in manual contexts); row call sites (buttons, filter chip, segmented segments, list-item leading icon, title-card radio) wrap them in `VerticalLayout { alignment: center }` so they center on the cross axis in rows.
- Media artwork eyebrow/headline are now absolute-positioned from the card bottom (54dp/36dp), inside the clip at both 128dp and 189dp heights.
- Outfit embedded at compile time via font imports in `ui/app.slint` (static 400/500/600/700 TTFs in `ui/assets/fonts/`, fetched from Google Fonts). Headings use Outfit (top app bar title 500, pane titles 500/600, section headings 500, card titles 500, artwork poster text 600); body/label/button text stays on the system sans (Roboto).
- MD3 Expressive shape bumps: title option cards and panels 20dp corners (panel padding 20dp, title-card padding 16dp), topic summary/saved cards 20dp, list items 16dp, preview card 16dp, snackbar 12dp, filter chips 10dp. Buttons/segmented remain full-pill per mock.

### Verified

- `cargo build` and `cargo fmt` pass with the pinned toolchain; only the expected unused `innertube-rs` warning remains.
- Embedded font payloads confirmed present in the binary; smoke run (4s) starts the window and event loop without panicking.
- Screenshot confirmation of the above is pending the next user screenshot round (no viewer/grim available in this environment).

## 2026-12-17 — M2.3: Renamed to IdeaBox, logo created

### Naming decision

Chosen name: **IdeaBox** (over IdeaTube).

- IdeaBox matches the product metaphor — the app unpacks a topic into a ready-to-copy package (titles, description, hashtags) — and pairs directly with the logo (sparkles bursting from a box). It is platform-agnostic if the generator later targets more than YouTube, and more ownable/distinctive as a brand.
- IdeaTube communicates "YouTube ideas" instantly, but implies YouTube affiliation (trademark risk), sounds like a channel/clone name, and locks positioning to one platform.
- Caveat: live name-collision/trademark searches were unavailable in this environment (search API returned 402; DuckDuckGo served a bot challenge). Verify Play Store / domain / social-handle availability for "IdeaBox" before committing publicly.

### Logo

- Primary mark (`ui/assets/logo-mark.svg`): open package box (primary front, darker side, lighter top face, lavender tape stripe) with pink/lavender/purple sparkles bursting upward. Fixed brand colors that read on both light surface and dark surface.
- App icon (`ui/assets/app-icon.svg`): same geometry recolored (white box on primary rounded tile) for the window/taskbar icon.
- Penpot: new `Brand - IdeaBox Logo` board on Page 1 (light tile, dark tile, app-icon tile, lockup with "IdeaBox — YouTube ideas, unpacked."). Export-verified.

### Applied

- App: window title "IdeaBox" + window icon from `app-icon.svg`; compact Create top bar shows the mark beside the title; desktop Create pane header is a logo + wordmark lockup; YouTube preview avatar now shows the mark instead of "IM" initials.
- Penpot mocks: all "Idea Machine" texts renamed to "IdeaBox" (4), preview avatars "IM" -> "IB" (4), Desktop boards renamed to `Desktop - IdeaBox` / `Desktop - IdeaBox / Dark`.
- Cargo package/binary name intentionally unchanged (`idea-machine`) for now; renaming the crate is a follow-up if desired.

### Verified

- `cargo build` passes (only the expected unused `innertube-rs` warning); 4s smoke run starts without panicking.
- Logo board export inspected: mark is legible on light and dark tiles, sparkles read as bursting from the box, app-icon tile version is balanced.

## 2026-12-17 — M2.3.1: Logo revised to open-top box with side flaps

Per feedback, the first mark (front tape stripe) read as a gift box. Revised geometry: front-facing box opened from the top with both covers flapped outward to the sides, a dark interior band at the opening, and sparkles bursting upward from it. The box face and app-icon face use subtle linear gradients (light lavender-purple to primary). Same file locations (`ui/assets/logo-mark.svg`, `ui/assets/app-icon.svg`) and Penpot brand board rebuilt + export-verified: the mark reads clearly at lockup size on light and dark tiles, and the app-icon tile version is balanced. No code wiring changes were needed.

## 2026-12-17 — M3: Android build (debug APK) verified on device

### Scope

Produce an installable Android build of the current app before starting backend work, and verify it on the USB-connected phone using the `android` CLI.

### Changes

- Split host logic into `src/lib.rs` (shared `setup_window`, package generator, desktop `run_desktop`, and the Android `android_main` entry via `slint::android::init` + `run_event_loop_until_quit`); `src/main.rs` is now a thin desktop entry.
- Cargo: `[lib] crate-type = ["cdylib", "rlib"]`; `cargo-apk2` metadata (`com.ideabox.app`, `aarch64-linux-android`, NativeActivity with `android.app.lib_name = idea_machine`, MAIN/LAUNCHER intent, fullscreen no-action-bar theme, label "IdeaBox").
- `innertube-rs` moved under `[target.'cfg(not(target_os = "android"))'.dependencies]`: its `rquickjs` dependency ships no `aarch64-linux-android` bindings and nothing calls it yet; backend remains desktop-first.
- Theme toggle glyphs replaced: the ☀/☾ text characters rendered as tofu on Android, so proper `moon.svg` (crescent path) and `sun.svg` (circle + rotated rays) assets were added and both toggles (top app bar, rail foot) now use `IconButton` with them. The unused `TextIconButton` component was removed.

### Verified

- `cargo apk2 build --lib --target aarch64-linux-android` (debug) succeeds with SDK 36.1 / build-tools 36.1.0 / NDK 30.0.16248370 / JDK 21, producing a signed `target/debug/apk/idea-machine.apk` (arm64-v8a native lib). The only warning is the known unused `innertube-rs` on desktop.
- Installed and launched on the connected phone via `android run`; cold launch renders the compact Create screen correctly (logo lockup, artwork headline, segmented control, outlined field with floating label, chips, Generate button, recent topics, centered nav icons) — see `screenshots/android-create3.png`.
- Library and History compact screens verified on device from captures (cards/sections packed under headings, centered icons, correct active destinations).
- Note: an in-place reinstall while the app was running left a black surface until force-stop + cold relaunch; clean launches render correctly. No crash appeared in logcat.

### Known limits / next steps

- No launcher-icon PNGs yet (no SVG rasterizer available in this environment); the APK installs with the default icon. The in-app/window icon already uses `app-icon.svg`.
- Debug-signed APK only; release signing config comes later.
- Backend (InnerTube) excluded from Android builds until the rquickjs Android-bindings issue is resolved or the dependency is replaced.

## 2026-12-17 — M3.1: Consistent fonts, status bar, system scheme + Monet dynamic color

### Issues addressed

1. Inconsistent fonts: body/label text relied on the unembedded system Roboto, so each platform substituted its own sans.
2. Android immersive/fullscreen: the status bar was hidden and content drew under it.
3. Android theming was static; the app should follow system light/dark and Material You (Monet) colors from the wallpaper.

### Changes

- Fonts: embedded Roboto 400/500 statics (`ui/assets/fonts/`) via compile-time `.slint` imports next to Outfit, so the M3 body face is identical on desktop and Android. Headings remain Outfit; body/labels/buttons are embedded Roboto everywhere.
- Scheme: `Theme.preference` (system | light | dark, default system) resolves `dark` from `Palette.color-scheme`; the toggle cycles system -> light -> dark -> system.
- Status bar: manifest theme changed from `Theme.DeviceDefault.NoActionBar.Fullscreen` to `...NoActionBar` (no longer immersive). Slint's automatic safe-area inset was not applied by this backend/theme combination (content drew under the translucent status bar), so the status-bar height is read at startup via JNI (`status_bar_height` dimen / density) into `AppWindow.top-inset`, applied as top padding on the main column. Desktop is unaffected (inset 0).
- Monet (Android): wallpaper seed colors are fetched at startup over JNI from the framework's generated `system_accent{1,2,3}_500` color resources (packed ints via `Resources.getColor`), then all tonal roles are derived from the seeds in `theme.slint` (`use-monet` + `Color.mix` towards black/white per scheme), so light/dark toggling re-derives correctly. Any JNI failure falls back to the static Tonal Spot palette. Seeds are read once at startup; changing wallpaper requires an app restart to re-seed.
- Crash fix found during verification: a failed `Color.red()` JNI call (instance component methods throw on this device) left a Java exception pending, and the next JNI call (`FindClass` in the inset fetch) aborted via CheckJNI with SIGABRT. All JNI helpers now clear pending exceptions on failure paths and on entry. The WallpaperColors/`Color` instance-method chain was replaced by the resource-int route above, which avoids those calls entirely.

### Verified

- Desktop `cargo build` passes; Android debug APK rebuilds, installs, and cold-launches without crashing (process alive, clean logcat apart from the one-line seeds diagnostic).
- On-device screenshots (`screenshots/android-monet9.png`, `android-monet-final.png`): status bar visible with content below it; system dark scheme followed; UI tinted from the current (brown) wallpaper seeds with readable contrast; sun/moon toggle renders as proper SVG icons; Roboto body text consistent.
- Remaining stage-level JNI debug prints were removed; a single startup `ideabox monet seeds:` log line remains in logcat.

## 2026-12-17 — M3.2: Roboto Flex throughout (expanded headings) + transitions

### Typography: Outfit -> Roboto Flex

- Removed Outfit entirely. The app now uses Roboto Flex everywhere: body/labels at normal width (`wdth=100` instances, weights 400/500) via the window default family, headings/display text at expanded width (`wdth=125` instances, weights 500/600) as the separate "Roboto Flex Expanded" family.
- Slint 1.19 has no `font-stretch` property, so width is baked in at build time: the full variable font (google/fonts `RobotoFlex[GRAD,opsz,slnt,wdth,wght].ttf`, fetched via the GitHub raw URL) is instanced with fontTools (`wdth` pinned 100/125, `wght` pinned per file, `opsz` 14 for body / 14-24 for display, `GRAD`/`slnt` 0), subsetting skipped (fontTools subsetter crashes on this font's variation data), expanded instances renamed to their own family. Instances live in `ui/assets/fonts/roboto-flex-{400,500}.ttf` and `roboto-flex-expanded-{500,600}.ttf`, embedded via `.slint` font imports like before. The earlier Google-served static files and Outfit files were deleted.

### Motion

- Enter fades: every screen body and tab panel starts at opacity 0 and animates to 1 (240ms ease-out) via an `init`-triggered property change (`animate opacity` on the container element). Slint 1.19 has no translation transform for layout roots (only rotation/scale), so the planned 8-10dp rise was dropped; the snackbar (manually positioned) animates `y` instead and slides/fades both in and out (always mounted, opacity/y bound to visibility with 200ms transitions).
- Sliding tab indicator: the primary-tabs 64x3dp indicator is now a single absolutely-positioned element whose `x` is bound to the selected tab and animated (300ms ease-in-out); tab label colors animate 180ms.
- State/color transitions (180-250ms `animate background`/`border-color`/`opacity`): buttons (including press overlay), filter chips, segmented segments, navigation indicators, cards/panels, top/navigation bars, snackbar, and the text-field border — so selection changes and light/dark/Monet scheme switches morph instead of snapping. Icon buttons already animated their hover/press background.

### Verified

- Desktop `cargo build` passes with no new warnings (only the expected unused `innertube-rs`).
- Android debug APK rebuilds/reinstalls and cold-launches cleanly on the connected phone (process alive, no crashes); on-device screenshot confirms Roboto Flex throughout (expanded headings, normal-width body), intact Monet tint/status bar, and that fade-in screens render fully (not blank).

## 2026-12-17 — M3.3: Dynamic tab indicator width (last UI fix)

The primary-tabs active indicator was a fixed 64dp line inherited from the mock spec. It now tracks the active label's measured text width: tab cells are explicit `TabCell` components exposing `label-width` (the label Text's preferred width), and the sliding indicator binds its width to the active cell's label width (animating both `x` and `width` over 300ms ease-in-out, so it grows/shrinks between "Titles"/"Tags" and "Description" while sliding). Verified on device: settled captures show the indicator spanning exactly the "Titles" label width; the generate -> results flow (recent topic -> Generate) works end-to-end on the phone. UI is considered complete; next milestone is backend work (real generation, clipboard, InnerTube).

## 2026-12-17 — M3.3.1: Tab indicator position/width animation sync

Follow-up to M3.3 from user testing: the edge-tab indicators settled slightly off-center, and during transitions the width changed visibly before the slide. Cause: the indicator's `x` binding referenced its own animated `width` (`(cell - self.width) / 2`), so the slide target moved while the width animation ran — the position chased the width change and could settle off by half the width delta. Fix: compute `x` from the static per-tab label widths (same ternary as the width binding) instead of `self.width`, so position and width animations run in lockstep from the same start/duration/easing and settle exactly centered. Verified on device with settled captures for all three tabs (short indicator under "Titles"/"Tags", wide under "Description", centered in each case) plus a full generate -> results tap-through.

## 2026-12-17 — M3.3.2: Tab indicator anchored to laid-out label geometry

User testing of M3.3.1 still showed slight edge-tab offsets. Root cause: indicator position/width were derived from formulas (`parent.width / 3`, `preferred-width`) rather than the label's actual laid-out geometry, so formula rounding/measurement differences showed up as center offsets at the edge tabs. Fix: `TabCell` now lays the label out at intrinsic size centered by layout wrappers and exposes its laid-out `x`/`width` (`label-x` = wrapper x + text x, `label-width` = text width); the sliding indicator anchors to `cell.x + cell.label-x` with width = active cell's `label-width`, so indicator and label share the exact same layout box by construction on every tab and density. Verified on device by pixel measurement of settled captures: indicator vs label-ink center offsets are +0.5px (Titles), +0.5px (Description), +1.0px (Tags) at density ~3.11 (<=0.3dp); widths exceed ink width by 3-7 device px (1-2dp total), which is the font's side-bearings included in the text advance width — the standard M3 measure.

## 2026-12-17 — M4: Backend v1 — hosted open-weight generation via proxy (templates remain fallback)

### Architecture

Generation now goes through a small hosted proxy instead of calling a model API from the app (the API key must never ship in the APK):

- Provider: Groq free tier hosting open-weight models (default `llama-3.1-8b-instant`; upgrade path is a one-line `GROQ_MODEL` change). Free-tier limits are per-model and modest (hundreds of requests/day order of magnitude; each generation is ~600 tokens) — sufficient for beta, and the response cache multiplies effective capacity. Cerebras was checked and deprioritized (no meaningful free tier; $5 promo credit behind a payment method). Gemini's free tier is larger but closed weights, so it was not chosen as primary.
- Proxy: Cloudflare Worker (`backend/src/index.js`, plain JS + `wrangler.toml`): validates input, serves KV-cached responses per (type, angle, topic) for 7 days when KV is bound, per-IP rate limit (10/min best-effort), calls Groq chat-completions with `response_format: json_object`, sanitizes output (titles <=100 chars, exactly the returned set padded client-side, description <=2000 chars, hashtags filtered to `#CamelCase`), never exposes the key.
- App client (`src/lib.rs`): `fetch_remote_package` (ureq + rustls/ring, serde JSON) against the compile-time `IDEABOX_BACKEND_URL` env var; generation runs on a background thread (`Arc<AtomicU32>` variant counter) and applies results via `invoke_from_event_loop`, so the UI stays responsive and shows a "Generating your package…" placeholder (`package-loading`) until the first package lands. Any remote failure (offline, 429, bad JSON, unset URL) transparently falls back to the existing template generator. Dependencies added: `ureq` (tls+json), `serde`, `serde_json` — all targets including Android (ring compiles under the NDK).

### Verified

- Desktop and Android (`cargo apk2`) builds pass with the new client stack.
- On-device tap-through (recent topic -> Generate) with no backend URL configured exercises the threaded template-fallback path end-to-end: loading placeholder clears, results apply correctly (`screenshots/android-backend-results2.png`).
- Worker code is delivered undeployed (needs the owner's Groq + Cloudflare accounts): `backend/README.md` has the exact steps — `wrangler secret put GROQ_API_KEY`, optional KV namespace, `wrangler deploy`, then rebuild the app with `IDEABOX_BACKEND_URL=https://ideabox-api.<account>.workers.dev`.

## 2026-12-17 — M4.1: Worker deployed; GROQ_API_KEY secret pending

User deployed the worker at https://ideabox-api.ideabox.workers.dev. Verified from this host (via explicit Cloudflare anycast IP resolution, since the sandbox resolver only returns AAAA records): `GET /` returns 200 `{"ok":true,"service":"ideabox-api"}`, but `POST /generate` returns 503 `{"error":"server_misconfigured"}` — the worker's missing-`GROQ_API_KEY` guard working as designed. App builds (Android installed, desktop rebuilt) now bake in `IDEABOX_BACKEND_URL` via `option_env!`; until the secret is set, generation falls back to templates. Next step is the owner's one-liner (`wrangler secret put GROQ_API_KEY` in `backend/`), after which POST /generate returns model output (KV cache still optional).

## 2026-12-17 — M4.2: Live AI generation verified end-to-end

### Fixes on the way to live

- Model rotation: `llama-3.1-8b-instant` is Enterprise-only now and 404s on free keys. Worker default moved to `openai/gpt-oss-20b` (open weights, strict structured-output support) with a comma-separated fallback chain in code (`GROQ_MODEL`, e.g. adding `qwen/qwen3.8-27b` as a second quota).
- Structured output: legacy `response_format: json_object` is rejected (400) by gpt-oss on Groq; the worker now uses strict `json_schema` (`video_package`, all fields required, `additionalProperties: false`) and `max_tokens` 1500 (reasoning models spend completion budget on reasoning), and passes upstream error detail through in 502 responses for diagnosis.
- Android INTERNET permission added via cargo-apk2 metadata (`android.permission.INTERNET`). Without it the app's DNS lookups failed (`No address associated with hostname`); with it, requests reach the worker (one transient upstream 502 during burst testing also observed, after which the app correctly fell back to templates).

### Verified live

- `POST /generate` returns 200 model output (`source:"ai"`, `model:"openai/gpt-oss-20b"`) for both film/explainer and song/explainer payloads.
- On-device: fresh install with baked-in backend URL, recent-topic tap -> Generate/Regenerate returns AI titles distinct from templates (e.g. "What is yellow about? A deep dive into Coldplay's classic") — full app -> worker -> Groq path confirmed (`screenshots/android-ai-live3.png`).
- Desktop binary rebuilt with `IDEABOX_BACKEND_URL` baked in (URL string present in the binary).
- KV cache is still unbound/optional: every generation currently consumes free-tier quota (~100 requests/day/model on Groq free). Binding KV (`wrangler kv namespace create CACHE`) is the recommended next step before wider testing.

## 2026-12-17 — M4.4: Product pass — multiple sets, abstracted errors, illustration with a role

### Why

User testing found the app functional but flat: failures were silent (template substitution with no explanation), each generation produced a single take-it-or-leave-it package, and the media illustration was decoration with no product role.

### Changes

- **Multiple sets per generation.** Remote and template generation now return up to 3 complete sets (each with 3 titles + description + hashtags). The worker asks the model for 3 genuinely different takes (curious / analytical / emotional) in one call (strict schema `sets[]`, `max_tokens` 3000, mood in prompt + cache key `gen:v2:...`). The Rust client stores all sets (`Arc<Mutex<Vec<Package>>>`), applies set 1, and a Set 1/2/3 pill switcher in the results swaps the current set via a `select-set` callback (also resetting the selected title). Template fallback generates the 3 template variants as the 3 sets. Until the worker is redeployed with the sets schema, the client correctly reports a hiccup and shows template sets.
- **Abstracted errors.** Remote failures surface as plain-language snackbars instead of silent substitution: no connection -> "No connection — showing offline templates", provider busy/5xx -> "Generator is busy — showing offline templates", parse/other -> "Generator hiccup — showing offline templates" (unset backend URL stays silent, templates are primary there). Results also label their source in the summary meta ("Film • Explainer • AI" vs "• Templates").
- **Illustration with a job.** The artwork is now a creative-direction control: tapping it on Create cycles three moods (Space mystery / Golden hour / Neon city) — gradient/planet/orbit palettes cross-animate (300ms), a pill labels the active mood, and the mood is sent to the backend prompt (and stored per package). On compact Results the topic summary becomes a full-width artwork hero (132dp, topic + meta overlaid, edit button floating top-right); on desktop the empty-results placeholder shows the artwork with "Made to be clicked" instead of bare text.

### Verified

- Desktop and Android builds pass; Android on-device captures confirm: mood cycling with pill + palette changes (Space mystery -> Golden hour -> Neon city), hero band with overlaid topic, Set 1/2/3 pills rendered with correct selected state, template-set fallback with the hiccup snackbar visible, and source-labeled meta. AI sets themselves activate after the worker redeploy (one `wrangler deploy`).

## 2026-12-17 — M4.3: First-generate reliability (remote fetch retries)

User testing: the first Generate after launch fell back to templates (after the loading placeholder), and only tapping Regenerate produced AI content. Diagnosis from device logcat: the first request failed transiently (upstream 502 during a burst window; cold-start DNS/TLS can contribute similarly), and the single-attempt client immediately substituted templates. Fix: `fetch_remote_package` now retries up to 3 attempts with short backoff (0.8s, 2s) and a 12s per-attempt timeout, logging each failed attempt; templates remain the final fallback only after all attempts fail. Verified on device: cold launch -> first Generate returns AI titles directly (one logged 502 on attempt 1, success on retry) with no Regenerate tap needed.

## 2026-12-17 — M4.5: Tone-package redesign — results as a vertical tone list (no tabs)

### Why

User direction: replace the tabs + set-pills results model with a single vertical list of tone packages (Creative / Formal / Expressive / Curious / Analytical). Each item is a self-contained package: tone tagline chip, title, full description, hashtags, and per-card copy actions. Selection still drives the desktop preview pane and Copy-all.

### Changes

- **Worker** (`backend/src/index.js`, in repo, not yet redeployed): schema `sets[]` items are now `{tone (enum of the five), title, description, hashtags}`; cache key bumped to `gen:v3:...:mood:...`; `max_tokens` 3000. One model call still returns the whole list.
- **Client** (`src/lib.rs`): `Package` is now `tone` + single `title`; `generate_tone_packages()` returns the five template tones offline; `try_fetch_remote_package` parses the new `sets[]` shape **and** the legacy single-package shape (its 3 titles become the Creative/Formal/Expressive packages sharing one description/hashtags), so AI tone packages render immediately against the currently deployed worker. Results are pushed to Slint as a `[PackageRow]` model (`packages` + `selected-package`), and tapping a card fires `select-set` to re-apply that package.
- **UI** (`ui/app.slint`, `ui/components.slint`): `ResultsContent` drops tabs, panels, and set pills for a scrolling `ListView` of `PackageCard`s (tone chip, title, description, hashtags, Copy title / Copy package, selected = secondary-container). Desktop preview pane and `package-text()` rewired to the single `pkg-title` property (renamed from `title` to avoid colliding with `Window.title`).

### Layout lessons (Slint 1.19)

- `alignment: start` on the `ResultsContent` root starved the internal scroll/list area: with start alignment the layout packs children at preferred height, and a `ListView`'s preferred height is effectively unset, so the list collapsed to a thin strip and the cards vanished. Removing it and giving `ResultsContent`/`ListView` `vertical-stretch: 1` lets the viewport claim the remaining height and scroll internally.
- A 12px spacer `Rectangle` ended up nested **inside** `PackageCard` (transparent, so invisible, but it provided no gap between cards). Moved into the delegate layout as a sibling.

### Verified / pending

- Desktop and Android builds pass; the tone list was verified on device before the final spacer fix: hero band, Creative/Formal/Expressive cards in a scrolling list with clean clipping above the Regenerate/Copy-all row, selection highlight on tap, per-card copy buttons (`screenshots/android-tones-verify1.png`, `android-tones-verify2.png`, annotated bounds in `android-tones-check.png`). Cards temporarily share one description/hashtags because the deployed worker still returns the legacy shape.
- **Pending owner action:** redeploy the worker (`cd backend && npx wrangler deploy`) to activate true per-tone AI packages (5 distinct descriptions). The final spacer-gap build is installed and launching cleanly; its visual gap check is pending (phone was on its lock/charging screen during the capture attempt).

## 2026-12-17 — M4.6: Worker redeployed (5-tone AI live); Penpot Page 1 synced to tone list

### Worker

Owner redeployed the worker. Verified live from host: `POST /generate` -> HTTP 200 with `sets[]` containing all five tones (Creative/Formal/Expressive/Curious/Analytical), each with distinct title, description, and hashtags, `source:"ai"`, `model:"openai/gpt-oss-20b"`; the `space mystery` mood visibly shaped the copy (cosmic framing throughout). The app's native `sets[]` path is now active (legacy-shape compat remains as a safety net). One transient upstream error was observed on the first probe call; the retry succeeded.

### Penpot sync (Page 1, v2 page untouched)

Rebuilt the results areas of all six results boards to the tone-list design, verified by PNG export of each board:

- **Phone - Generated results (light + dark):** topic summary replaced by the 132dp hero band (artwork clone with its baked-in texts stripped, overlaid eyebrow/headline, floating edit circle top-right); Primary tabs, Title ideas, and Spacer removed; scrolling `Tone list` (clipped flex column) inserted above the pinned Regenerate/Copy-all actions.
- **Desktop - IdeaBox (light + dark):** Results pane keeps its header; tabs and title panels replaced by the tone list filling the pane. Preview pane untouched.
- **Tablet / Results (light + dark):** same Results-pane treatment; the pane's redundant Topic summary removed (summaries are compact-only in the app).

Cards mirror the app's `PackageCard`: tone chip (primary-container pill), title, full description, hashtags, outlined Copy title / Copy package buttons with icons, first card selected (secondary-container). Mock content is the live AI output for "Yellow" (space mystery mood) captured from `POST /generate`, so design and backend match exactly.

### Notes

- Penpot's font catalog exposes Roboto Flex at weight 400 only, so mock text uses Roboto (400/500/600) — consistent with the existing mock labels. The app's build-time Roboto Flex + Expanded instancing is unchanged.
- Removed the now-obsolete tab-era boards from Page 1 (`Phone / 3 Description`, `Phone / 4 Tags`, and their dark variants); recoverable via Penpot version history. Also removed stray orphan shapes left by failed build attempts.
- Penpot MCP operational notes: pass `sessionId` explicitly (default routing silently runs against an empty context when no single session is selected); keep `execute_code` calls short — `design.penpot.app` intermittently returns Cloudflare 504s on long calls (e.g. waiting 60s for layout). Changes persist through gateway timeouts; verify by read-back or export instead of long waits. Text wrapping in flex requires `growType: 'auto-height'` (default auto-width overflows single-line).

## 2026-12-17 — M5.1: YouTube flow backend — worker /search + /nudge (deployed)

New direction (user): Start from a topic and immediately see three YouTube-style angle cards (real thumbnail + title); pick one and nudge it; then a working plan (hook, outline, description, tags, editable + tick-off); Library becomes an Idea/Scripting/Ready/Posted board. Phased: M5.1–M5.2 backend + Start/Pick now; Make/board next.

- `POST /search` proxies YouTube Data API v3 (key server-side as `YOUTUBE_API_KEY` secret): one `search.list` (100 units, order=viewCount) + one `videos.list` for statistics (1 unit), then derives three angles — **proven** (most views), **rising** (best views/day), **untried** (newest remaining from a different channel). Results KV-cached 24h per (type, topic) — the bound `CACHE` namespace makes repeated topics free against the 10k units/day quota (~100 fresh lookups/day). Quota exhaustion maps to a distinct `youtube_quota` 503 so the app can say so honestly.
- `POST /nudge` rewrites a single title per instruction ("shorter", "more mysterious") via the existing Groq chain with a strict `{title}` schema.
- Deployed by agent via wrangler (account OAuth present on host); `/nudge` verified live (returns shortened AI titles), `/search` correctly returns 503 `server_misconfigured` until the owner sets the `YOUTUBE_API_KEY` secret. Generate logic refactored behind a shared `groqChat` helper, behavior unchanged.

## 2026-12-17 — M5.2: Angles flow in app — Start cards + Pick/nudge (Phase 1)

- Create's Generate now starts a search: `search-angles` callback fetches `/search` on a thread (3 attempts, quota/config errors fail fast), downloads the three `mqdefault` thumbnails, decodes JPEGs with the new pure-Rust `image` crate to raw RGBA on the worker thread (`slint::Image` is not Send — images are constructed on the event-loop thread), and applies them to three explicit angle property triples (kind/title/meta/thumb). Meta lines are formatted client-side ("Channel • 1.2M views • 3 years ago") with civil-date math done by hand (no chrono).
- New `AnglesContent` screen (phone compact + desktop results pane): header with back, three `VideoCard`s (16:9 thumbnail, angle-kind chip overlay, title, meta; tap to select, selected = secondary-container), nudge chips (Shorter / More mysterious / More curious / More formal) + free-text field + Apply. `apply-nudge` rewrites the selected card's title via `/nudge` (template fallback offline: "shorter" trims at a word boundary). "Make my plan" is a Phase-2 placeholder snackbar for now. Failures surface as plain snackbars ("No videos found…", "YouTube search budget used up for today…", "Video search isn't set up yet") and return to the form. The previous tone-list results flow remains in place behind the scenes for the Phase-2 Make screen.
- Verified: desktop + Android builds clean; APK installed on device (process alive). On-device visual verification pending (phone on lock/charging screen during capture, and `/search` needs the owner's YouTube key first). **Owner action:** create a YouTube Data API v3 key (Google Cloud Console) and run `npx wrangler secret put YOUTUBE_API_KEY` in `backend/`.

## 2026-12-17 — M5.3: Color system fix — generated MD3 tonal palettes (contrast by construction)

User testing: colors didn't match MD3 guidelines, contrast needed fixing before Phase 2. Diagnosis: the static fallback role hexes were spec-correct, but the Monet branch derived every role by naive sRGB `Color.mix()` toward black/white. Lightness steps drift with seed hue/chroma (e.g. orange seed failed WCAG in audit: white on primary 3.79:1, primary hashtags on cards 3.52:1; yellow-family seeds are worse), and containers stayed oversaturated vs MD3 tones.

Fix: palettes are now generated in Rust from the primary/secondary seeds using CIE Lch tonal steps (tone = L*) per the Tonal Spot scheme — primary/secondary/neutral/neutral-variant palettes (neutral at reduced chroma from the primary hue), each role at its spec tone for light and dark. Because text/background pairs sit at spec tone distances, WCAG contrast holds by construction for any seed. `ui/theme.slint` now just selects between the Rust-set `*-light`/`*-dark` role properties (spec hexes remain as first-frame defaults); the Slint-side mixing and Monet seed passthrough are gone. Desktop generates from the baseline purple seed; Android from the wallpaper accents.

Verified: new `palette_tests` unit test asserts >=4.5:1 for all eight text/background role pairs across six seeds (purple, blue, orange, amber, green, pink) in both schemes — passes. Desktop + Android builds clean; on-device capture (dark, pink wallpaper seed) shows properly tonal surfaces/containers with strong text contrast (`screenshots/android-colors2.png`, `android-colors3.png`).

## 2026-12-17 — M5.4: Phase 2 complete — Make plan screen + Library board (full loop verified)

- **Worker `/plan`** (deployed, verified live): chosen title + topic/angle/mood context -> `{hook, outline[5], description, hashtags}` via strict schema. Search ranking changed from `order=viewCount` to relevance-first (statistics still rank proven/rising server-side), so "proven" means most-viewed among on-topic results.
- **Make screen**: "Make my plan" creates a persistent Project and opens the plan — editable title, opening hook (first 15 seconds), tick-off outline checklist, description, hashtags, board-column selector, Copy plan. Hook/description use std-widgets `TextEdit` with word-wrap (plain `TextInput` doesn't wrap). Every edit autosaves.
- **Persistence**: projects stored as JSON (atomic tmp+rename writes) — `dirs::data_dir()` on desktop, JNI `getFilesDir()` on Android (store path resolved once at startup via `OnceLock`).
- **Library board**: Idea/Scripting/Ready/Posted columns with horizontal + per-column vertical scrolling (explicit heights — Slint collapses auto heights for nested ScrollViews), cards with topic/title/kind/updated + Forward/Back moves, tap to reopen the plan. Empty-state text when no projects exist.
- **Verified end-to-end on device**: search -> three real angle cards -> pick -> nudge -> AI plan (hook/outline/description) -> board cards that persist across reinstall and relaunch (`screenshots/android-phase2-2.png`, `android-phase2-board2.png`, `android-phase2-board6.png`). The owner set the `YOUTUBE_API_KEY` secret during this session, so `/search` is live. Known tuning item: one-word topics (e.g. "Yellow") return mixed relevance results — richer topic text ("Yellow Coldplay") works better.

## 2026-12-17 — M5.5: Simplification pass — three original ideas, optional plan, quiet Library

User feedback: the app felt like too many decisions for someone who just wants YouTube content ideas. Reframed the core task as "tell us a topic → get three original ideas" and removed workflow vocabulary that users shouldn't need to understand.

- **Start:** Create now asks one question ("What's your video about?"), one topic field, one CTA ("Get 3 ideas"), and two optional example topics. Removed the artwork selector, Song/Film segmented control, and required Video angle chips; topic type is now general/inferred (`type:"topic"`).
- **Ideas:** `/search` now uses one relevance-ordered `search.list` call (100 YouTube units, no second `videos.list` statistics call) and caches 24h. Groq turns the three distinct-channel reference videos into three **original** ideas `{angle label, title, viewer reason}`; reference video title/channel/thumbnail are explicitly separated and labeled in each card as inspiration. Worker prompt says not to copy reference titles. Gone: Proven/Rising/Untried labels and view-count/age scoring. Verified live for "Interstellar": three distinct ideas (Wormhole mechanics / Zimmer's score / spacecraft engineering) with rationales and source thumbnails.
- **Pick/refine:** tap a card to select; one primary "Build this idea" action. Title tweak is collapsed behind "Adjust the title (optional)" with one free-text instruction field—no always-visible preset-chip matrix. The plan receives the AI-generated angle label/title and the actual reference video title separately. Visible title app-bar/heading duplication was reduced.
- **Make:** Plan focuses on title, 15-second hook, and tick-off outline. Description + hashtags are behind a single "optional" disclosure. Removed board-stage picker and duplicate in-content back button. Plan requests now send neutral mood/general topic rather than invisible Film/Explainer/Space-mystery defaults; template fallback also uses a generic angle-aware starter hook.
- **Return:** Library is now a simple saved-ideas list. Removed Idea/Scripting/Ready/Posted columns and movement controls, and removed History from primary navigation. Plans remain local and reopen from the list; navigation explicitly exits a plan when switching destinations.
- **Simplified implementation:** removed unused InnerTube dependency (YouTube requests go through the Worker), old board/nudge/status UI components, and unused views/day date-formatting code. Updated README and Worker API docs. Worker redeployed (version `5b34b06b-7a38-4570-8d65-9a1632ab5946`); `/search` and `/plan` verified live.

### Verification

- Desktop `cargo build`, Android `cargo apk2 build --lib --target aarch64-linux-android`, `cargo fmt --check`, and the MD3 palette contrast test pass.
- Simplified APK installed without foregrounding (the user was actively using the phone); no fresh on-device screenshot yet. **Penpot mocks are not synced to this simplification pass yet**; the v2 source page remains untouched.

## 2026-12-17 — M5.6: Five ideas per search + single-axis scrolling

- **More to choose from:** `/search` now returns five original ideas instead of three (five reference videos, schema `minItems/maxItems: 5`, fiveCards set key bumped to `ideas:v3` so old three-idea cache entries are not reused).
- **Overflow fix:** the idea list now uses one `[IdeaRow]` model with cards constrained to the viewport width (`width: 100%`, `horizontal-stretch: 1`, `viewport-width: self.width` on the scroll areas, wrapped meta text), so long titles no longer widen the view and enable horizontal scrolling. Removed the fixed `angle-kind-0..2` properties and per-card setters.
- Verified on device: the five-idea screen renders and a horizontal swipe leaves it unchanged while a vertical swipe scrolls (no x-axis scrolling).

## 2026-12-18 — M5.7: Plan fields grow with their content, per-part copy

- **Auto-growing plan fields:** title, opening hook, description, hashtags and every outline row are now multiline `AutoField`s. An invisible mirror `Text` reports the wrapped height so each box expands instead of clipping (the old fixed 48/88/128 px boxes and single-line inputs are gone).
- **Outline alignment:** the tick box lives in a full-height hit strip and is centered vertically against the (now variable-height) outline row; ticked rows dim.
- **Copy each part:** copy buttons next to Title, Opening hook, Outline, Description and Hashtags copy that section alone (Copy plan still copies everything). Clipboard is now real on Android via the app's `ClipboardManager` (JNI); the snackbar confirmation stays.
- Verified on device with a long seeded plan: all fields wrap and grow, no clipping, and a pasted copy of the hashtags appeared in the Create topic field.

## 2026-12-18 — M5.8: Native multiline fields (no nested widget chrome), marked-only outline copy

- **AutoField rewritten on the built-in `TextInput`** (`single-line: false`, `wrap: word-wrap`) instead of the styled std-widgets `TextEdit`. The std widget drew its own border/background inside our container ("island in an island") and reserved internal scroll padding, which is why text still clipped. The built-in input has a content-based preferred height, so the single outer box simply grows with the wrapped text.
- **Outline copy copies only ticked beats** (`1. ...` with their original numbers); when nothing is ticked the snackbar says "No beats marked" instead of copying.
- Verified on device with a long seeded plan.

## 2026-12-18 — M5.9: Home rotation from your own history, Recent list, tick polish

- **Taste-ranked suggestions:** `build_suggestions` scores saved topics by recency (1/(1+rank)) and repeat count, then fills with starter topics. The home "Try a topic" cards rotate through the ranked list every 5 s (window `Timer`, shared index).
- **Recent list on Create:** the five most recent saved ideas (topic + title + when) sit below Try a topic; tapping one reuses its topic.
- **Tick + outline copy:** the check glyph is 16 dp inside the 24 dp box (it was a 24 dp glyph at a 4 dp offset, so it looked off-center); copied outlines renumber marked beats from 1.

## 2026-12-18 — M5.10: Width-safe cards and a properly centered outline tick

- **No horizontal spikes:** list cards now wrap their headline/meta and take `min-height` instead of a fixed 64 px (they grow vertically); every main ScrollView pins `viewport-width: self.width`; the plan's topic/kind line and the multiline inputs wrap (`min-width: 0` on the input). Long text can no longer widen a page.
- **Outline tick:** the checkbox now lives in a centered `VerticalLayout` that fills the dynamic row height, and the check glyph is centered by formula inside its 24 dp box.
- Outline copy already includes only ticked beats and numbers them from 1.

## 2026-12-18 — M5.11: Paragraph prompts, optional references, in-place topic tips

- **Topic field is a prompt:** Create now uses a multiline native input (same AutoField as the plan), so a few words or a full paragraph brief both work; the worker accepts up to 600 chars.
- **YouTube references are optional:** `/search` only needs `GROQ_API_KEY`. If YouTube isn't configured, the search fails, or nothing relevant comes back, it still writes five original ideas from the brief alone (cards then show no "Inspired by" line). Reference videos are assigned round-robin and the YouTube query is built from stop-word-filtered keywords instead of the raw paragraph. Cache key bumped to `ideas:v4`.
- **Topic tips rotate in place:** the two "Try a topic" slots are fixed positions whose text advances independently (even/odd entries) every 5 s, instead of the list shifting between columns.
- **Outline select-all:** a Mark all / Clear all action next to the outline toggles every beat; copied outlines include only ticked beats and renumber them from 1.

## 2026-12-18 — M5.12: Library edit mode, calmer Create header

- **Create screen:** larger heading (28 px), tagline unchanged, no field label, and a short placeholder ("Describe the video you want to make"); more breathing room above Get 5 ideas.
- **Library edit mode:** Edit / Done in the header toggles selection; cards show a check box and toggle instead of opening. A bottom bar offers Select all / Clear all and Delete (N); deleting removes the selected projects, saves the store, clears the open plan if it was deleted, and returns to normal mode.
- **Outline tick:** the check glyph is now centered by formula (16 dp glyph inside the 24 dp box), and the box itself is centered against each variable-height row.

## 2026-12-18 — M5.13: Topic carousel

- "Try a topic" is now a carousel: one card at a time showing the topic plus a short prompt (the saved idea title, or a starter line), with ‹ › arrows and page dots. The 5 s timer still advances it; suggestions became `SuggestionRow { topic, prompt }`.

## 2026-12-18 — M5.14: MD3 icon buttons in the topic carousel

- Replaced the text chevrons with MD3 icon buttons (48 dp round targets, 24 dp glyphs). Added a mirrored `forward.svg` and the matching `Icons.forward` theme entry. The carousel card itself is a contained-style MD3 item with the dots below.

## 2026-12-18 — M5.15: Swipeable MD3 carousel

- Followed the MD3 carousel anatomy more closely: the item card is clipped with a peek of the next item (multi-browse feel), horizontal swipe advances/rewinds (pointer events with press/move/up/cancel tracking so a scroll gesture that cancels the touch still counts), and the dot indicator stays for jumping. Dropped the arrow buttons since MD3 carousels don't use them.

## 2026-12-18 — M5.16: Carousel transition, no peek

- Dropped the next-item peek sliver (it read as a stray few pixels) and added a real transition: the page index eases over 260 ms so the card slides 28 px from the direction of travel while fading in. Swipe and dots still navigate.

## 2026-12-18 — M6.1: Narrated explainer — scene script, voice and illustrations

- Provider choice: OpenAI behind the Worker (one `OPENAI_API_KEY` secret covers both `gpt-4o-mini-tts` narration and `gpt-image-1` illustrations); Groq (already wired) writes the scene script. No keys in the app.
- Worker: `POST /scenes` turns a plan's hook + outline (ticked beats win) into 5–8 scenes `{ narration, caption, imagePrompt }`, KV-cached 7 days, with a server-appended style suffix locking every illustration to flat-vector violet explainer art with no text in the image. `POST /tts` streams MP3 bytes and `POST /image` returns PNG bytes; both answer `503 media_not_configured` until the secret is set. Media endpoints get their own 30/min/IP bucket.
- App: the plan screen gains a "Narrated explainer" section. "Create narrated explainer" writes the script first and shows scene cards (caption, narration, status) immediately, then downloads one MP3 and one PNG per scene into `media/<plan id>/` with live progress ("Scene 2 of 5…"), decoding PNGs (new `image` png feature) into the storyboard cards. Tapping a card copies its narration. Opening another plan clears stale scenes. Without the server media key the flow ends at "Script ready — voice & illustrations appear once the server media key is set".
- Verified: Worker deployed (`964d8734…`); `/scenes` returns style-locked scenes live, `/tts` and `/image` return the clean 503. On device, creating narration for a saved plan showed the storyboard cards and the no-key status, and tapping a card copied its narration (Android clipboard preview). MP4 composition (slides + pan/zoom + captions) is the next phase — Workers cannot run ffmpeg.

## 2026-12-18 — M6.2: Free media providers (no frontier API key needed)

- No OpenAI key on the account, so the media endpoints now run free by default: Cloudflare Workers AI on the same account (`@cf/black-forest-labs/flux-1-schnell` images, `@cf/deepgram/aura-1` speech) behind a new `[ai]` binding, with Google Translate TTS (sentence-chunked at 180 chars, frames concatenated) and Pollinations as fallbacks. Setting `OPENAI_API_KEY` still switches both endpoints to OpenAI automatically.
- Pollinations answers 402 from Cloudflare egress IPs (verified), so it cannot be the primary path from a Worker; Workers AI flux returns a JPEG byte stream (the model rejects width/height inputs — schema error 5006 — so the prompt's composition wording carries aspect; frames are square and center-cropped to the card's 3:2 in the app).
- App: final status now reports real counts ("Ready: X/6 voices, Y/6 illustrations"), and image files are named by magic bytes (`.jpg`/`.png`) instead of assuming PNG.
- Fixed a latent config bug found via the deploy error: the `[[kv_namespaces]]` header in `wrangler.toml` was commented out, so the CACHE binding never actually existed and responses were never cached. It is now a real KV binding (confirmed in deploy output), so `/search`, `/plan`-adjacent and `/scenes` caching works as documented.
- Verified live + on device: Worker `/tts` and `/image` return real MP3/JPEG bytes in ~1–5 s each; creating a narrated explainer for a saved plan produced all 6 scene cards with illustrations and "Voice ready", with `scene-0..5.mp3` and `scene-0..5.jpg` saved under `files/media/<plan id>/` on the phone.

## 2026-12-18 — M7.1: Compile narrated explainer to MP4 on-device

- No ffmpeg (Cloudflare Workers cannot execute binaries, and a compose server would be new hosting): the phone compiles the video itself with Android's MediaCodec/MediaMuxer — the hardware equivalent of ffmpeg's encode/mux stages, already on every device. cargo-apk2 now compiles `java/com/ideabox/VideoComposer.java` into the APK (`java_sources = "java"` in Cargo.toml); Rust calls it over JNI (`composeSafe` returns errors as strings — reading Java exceptions via `exception_occurred` aborted under CheckJNI, found via tombstone).
- Pipeline: each scene's illustration is held for its narration's duration (probed via MediaMetadataRetriever) at 24 fps, 1280x720 H.264, with a slow alternating zoom (Ken Burns) and BT.601 RGB->YUV420 conversion in Java. Because this device's MediaMuxer rejects MP3 tracks in MP4 ("Failed to add the track to the muxer"), the narration is decoded MP3->PCM->one AAC track with cumulative scene timing baked into timestamps, then video+AAC are muxed and exported to Movies/IdeaBox via MediaStore (plus a private copy in the plan's media dir).
- UI: "Compile video (MP4)" under the narrated explainer section with a live progress line (label + percent polled from the composer's static fields; the poller cannot overwrite the final status). Compiling a plan with no scene assets says so instead of failing.
- Verified on device: compiling the 6-scene Interstellar plan produced a valid 4,995,192-byte MP4 in Movies/IdeaBox (ftyp mp42, 47.1 s, one vide + one soun track; private copy kept), status "Video saved to Movies/IdeaBox/ideabox-<plan id>.mp4". Desktop build shows the same UI with an honest "runs in the Android app" error.

## 2026-12-18 — M7.2: Play video right after compiling

- A filled "Play video" button now sits directly under "Compile video (MP4)" whenever the current plan has a compiled MP4: it appears immediately on compile success, and on reopening a plan whose `media/<id>/video.mp4` exists (status reads "Video ready to play"). Starting a recompile or regenerating narration hides it; a failed recompile only restores it when the previous file is untouched (same size+mtime). Desktop never shows it (playback is Android-only).
- Playback is a dedicated in-app `PlayerActivity` (VideoView + MediaController, landscape, immersive, screen-on), declared as a second activity in Cargo.toml after the launcher activity's meta-data/intent-filter so the NativeActivity entry keeps them. Tapping Play goes Rust -> JNI `VideoComposer.playVideoSafe` -> startActivity with the private MP4 path; Back returns to the plan.
- Verified on device: reopening the compiled Interstellar plan showed Play video; tapping it resumed PlayerActivity, NuPlayer decoded video/avc 1280x720 + AAC with position advancing (00:25 at capture, 0 dropped frames) and working transport controls; Back returned to the plan screen. (ADB screencap renders SurfaceView layers black on this device, so frames were verified via MediaPlayer state rather than pixels.)

## 2026-12-18 — M7.3: Share/open-with, photo images, orientation and voice choices

- Open/Share replace the in-app player (PlayerActivity removed): "Open video" starts the system Files app directly for the exported Movies/IdeaBox MP4 when one resolves by trying to start it (Files by Google `nbu.files`, legacy `nmonster`, Samsung My Files, AOSP DocumentsUI — tried in order, package-visibility rules make resolveActivity unreliable), otherwise shows the app chooser; when the user picks an app it opens there (Photos/Gallery/Files). "Share video" sends the MediaStore URI via ACTION_SEND chooser. Both appear with Compile-gating as before.
- Narrated-explainer options, persisted per plan (serde-defaulted fields, old stores keep working): Images = Photos (default) or Illustrations; Orientation = Landscape (16:9) or Portrait (9:16); Voice = Female (default) or Male. MD3 pill choice rows in the plan screen.
- Real photos instead of generated art when Photos is selected: `/scenes` now also returns a concrete `searchQuery` per scene, and `/image` photo mode searches Wikimedia Commons (1600px thumbnails — EXIF-oriented and small, unlike 14MB originals; with retry on Commons' intermittent "too busy" payloads), then Openverse, then falls back to generated illustrations per scene. Openverse's anonymous tier 429s from Cloudflare egress IPs, so it is secondary only. Query handling normalizes comma keyword lists (phrase searches returned zero) with progressive shortening (full list -> first comma segment -> prefixes).
- Orientation threads end-to-end: Worker style suffix wording (Workers AI FLUX rejects size inputs), /image size param, app center-crop (16:9 / 9:16), and composer frame size (1280x720 / 720x1280). Voice threads to /tts: male = OpenAI onyx / Aura-1 default, female = OpenAI nova / Aura-2 Thalia, Google TTS fallback either way.
- Regeneration now clears stale scene-* files first (a shorter new script previously left orphan scenes the composer would include, and an old .jpg could shadow a new .png).
- Verified: Worker live (portrait scenes with searchQuery + vertical suffix; real Commons photos in both orientations, e.g. a cast-iron skillet and an orchestra shot; male/female TTS return distinct MP3 streams). On device: portrait+photos regeneration produced 5/5 voices+images with portrait photo storyboard cards; portrait compile produced a 720x1280, 61.1s MP4; Open went straight to Files by Google's preview, Share opened the system sheet with WhatsApp/Files/Photos/Telegram targets.

## 2026-12-18 — M7.4: Consistent photorealistic frames + natural neural voice

- Removed the Photos/Illustrations choice and the scraped-photo mode entirely (irrelevant stock killed the feel). `/scenes` now returns a per-video `visualBible` (one sentence pinning the recurring subject, wardrobe, setting, lighting, palette) which the Worker injects into every frame prompt with a locked photorealistic suffix (cinematic film still, consistent subject/wardrobe/setting, no text/collage). Consistency also gets the shared per-video seed where the provider accepts it (Workers AI FLUX rejects seed/width/height — verified 5006 — so the bible repetition carries consistency there; the seed still applies to the Pollinations fallback).
- Voice quality root-caused: the female path had been silently falling through to robotic Google TTS because Aura-2 speakers are bare enum names (`thalia`, per the schema error listing them), not `aura-2-thalia-en`. Fixed: female = Aura-2 Thalia, male = Aura-1 default, both verified serving via Worker logs (Edge TTS neural voices were implemented and tested but Microsoft rejects the Worker WebSocket handshake, so that path was removed rather than left as dead latency). Google remains last-resort fallback. `/scenes` also retries the Groq call once (strict-schema validation flakes intermittently — reproduced twice live).
- App: image-source choice/props/callbacks and the project field removed; narration sends the plan seed (FNV hash of plan id) with every frame. Orientation and voice choices remain, both persisted per plan.
- Verified: Worker live (visual bible with identical subject repeated across prompts; photorealistic bible-conformant frame generated; both voices served by Aura per logs). The APK builds/installs cleanly; an on-device regeneration rerun was blocked by the phone being in active use during the session, so the new storyboard look is verified at the Worker level rather than on-screen.

## 2026-12-18 — M8.1–M8.4: Shot-list studio (from the video studio brief)

Following "IdeaBox video studio agent prompt.md". Host verification tooling: static ffmpeg/ffprobe 7.0.2 in /tmp (the host has none).

- M8.1 baseline (real export, before): 720x1280, 24 fps, measured video bitrate 1,875,210 bps (1.88 Mbps vs 2.5 requested), 61.1 s, 15.3 MB; contact sheet confirmed unrelated hard-cut stills, no captions. Saved as screenshots/m84-before.png.
- M8.2 Worker: `/scenes` now returns a shot list (2-3 shots per scene, each `{ prompt, shotType, motion }`) plus a `visualLanguage` built on a recurring MOTIF (never a person), with style presets (cinematic / documentary / graphic) and a target (teaser 4-6 scenes x 10-16 words by default, explainer 5-8 x 18-32). Prompt suffixes are positively phrased (FLUX has no negative prompt). `/image` calls FLUX with `steps: 8`, caches results by prompt hash in KV (7 days), and shots are capped at 18 per video. Cache key bumped to `scenes:v4`.
- M8.3 Rust: storyboard model persisted as `scenes.json` (narration + per-shot id/prompt/type/motion/file), multi-shot downloads (`scene-N-shot-M.jpg`), inline narration edits, per-shot Regenerate / Motion cycle / Remove, style+format choices persisted per plan, and `ideapack.txt` (title, description, hashtags) written for the upload pack. Old single-image plans still load.
- M8.4 Composer rewrite: Canvas + float `Matrix` drawing from one pre-upscaled source per shot (no integer-crop judder), eased (smoothstep) zooms 8% and pans, hard cuts between scenes with 0.35 s dissolves inside a scene, word-timed karaoke captions (active word in primary), hook text at 0 s, a 1.5 s end card with title + CTA, one shared grade (tone curve, vignette, grain), VBR at 4.5 Mbps, loudness normalised toward -16 LUFS with a limiter, and a `.srt` written beside the MP4.
- Measured on the device export (same plan, existing assets): 720x1280, 48.6 s, video bitrate 5,425,344 bps (+20% vs requested, inside the 30% tolerance), audio 128 kbps AAC, integrated loudness -15.1 LUFS (fixed a units bug: mean square must be normalized to [-1,1], previously it clamped gain to 0.25), per-frame motion step spread 5.0% mid-shot (smooth, no lumps). Captions, hook and end card verified on pulled frames; a caption color bug (default black fill) was found and fixed. After sheet: screenshots/m84-after.png.
- Not yet verified (stated plainly): multi-shot scenes and dissolves on a real export, style sample frames, and a true 20-30 s teaser run. Cloudflare Workers AI returned "used up your daily free allocation of 10,000 neurons" during this session (resets 00:00 UTC), so no NEW images could be generated; the composer was verified against the plan's existing images plus a test scenes.json. UI is a pragmatic version of the brief's studio bench: style picker is a pill row (no sample frames yet), storyboard cards have shot strips with a Regenerate/Motion/Remove row, editable narration, a "Make video" button, and result actions Open / Share video / Share upload pack.

## 2026-12-18 — M8.5: Robust shot-list generation + clear errors

- The recurring "Generator hiccup — could not write shots" was reproduced: Groq's strict-schema validation fails intermittently on the long nested shot list (`json_validate_failed`, empty generation). `/scenes` now asks for plain JSON (`json_object` mode, exact shape stated in the prompt), sanitizes the shape in code, uses temperature 0.5, a 6000-token budget (truncation was one cause), three attempts, and a model fallback chain `openai/gpt-oss-20b,openai/gpt-oss-120b` (separate free quota per model). Live: 3 of 4 fresh generations succeed; the remaining failure is Groq's TPM rate limit (8k tokens/min on 120b), which is transient.
- The app no longer collapses every failure into one string: `rate_limited` -> "Too many tries in a minute…", `upstream` -> "The AI model is busy or out of quota — try again shortly", network -> "No connection…". The Worker's error code is parsed from the response body.

## 2026-12-18 — M8.6: Fail fast when the daily AI quota is used up

- Why shot generation "took forever and stopped after one": with the Workers AI free allocation exhausted, every /image call failed at FLUX and then hung in the Pollinations fallback (no timeout) for each shot, while the one image that appeared came from the KV cache. The app kept marching through shots with no visible progress.
- Worker: quota errors from Workers AI now return `503 {error:"ai_quota"}` immediately instead of falling through, and the Pollinations fallback fetch has a 20 s abort timeout.
- App: a 503 from /tts or /image stops the whole generation loop (not just the current scene) and the status says "Daily free AI quota is used up (it resets at 00:00 UTC) — saved X/Y voices, Z/W shots". Verified live: /image now answers `{"error":"ai_quota"}` in 0.7 s.

## 2026-12-18 — M8.7: Desktop layout fix + desktop Penpot screens restored

- Desktop (width >= 600) showed a blank content area: the wide branches relied on an opacity enter-animation (`opacity: 0` + `init` -> 1) that left them invisible, and the wide Create `HorizontalLayout`/panel had no stretch/layout so it collapsed. Removed the enter-fade from all wide branches, gave the wide layout and Library/History branches `vertical-stretch: 1`, put the left panel's ScrollView inside a VerticalLayout with `content-width`, and made the Create heading wrap (it clipped in the 360px panel). Verified with an offscreen Slint software-renderer capture at 1440x900 and 800x900 before removing the temporary harness; the pre-fix capture was blank except the rail. Compact (Android) branches are unchanged.
- Penpot: after deleting the old screens (previous entry), the Desktop/Tablet boards were missing. Restored them as current-app boards in the free area right of Foundations: Desktop - Create and Tablet - Create, each in light and dark (1440x1024 / 840x900), mirroring the fixed wide layout. Verified zero overlapping boards on Page 1 afterward.

## 2026-12-19 — M8.8: Responsive wide layouts (no more full-bleed results)

- At desktop widths the Five Ideas cards stretched to the full pane (~1450px wide with ~800px-tall thumbnails, one per screen). The wide angles and wide plan branches now use a centered max-width column (680px / 760px, same pattern as wide Library), and VideoCard thumbnails are capped at 320px tall. Verified with offscreen renders at 1920x1080: two idea cards now fit in the first screenful with text visible.

## 2026-12-19 — M8.9: Rail cleanup + desktop display scaling

- Removed the plus (new-idea) tile from the navigation rail; Create/Library destinations now sit at the top of the rail.
- Desktop builds get a display-scale pill at the foot of the rail (80% / 100% / 125% / 150%, tap to cycle). The choice persists to `ui-scale.txt` beside the projects store and is applied at startup through the winit backend's `SLINT_SCALE_FACTOR` (Slint exposes no runtime setter; an explicit environment value wins). The snackbar says a restart is needed to apply. The control is gated by a `desktop-build` flag set from `cfg(not(target_os = "android"))`, so Android never shows it. Verified in an offscreen render at 1440x900: rail shows the scale pill and no plus tile. Penpot desktop/tablet mock rails had their "+" glyphs removed to match.

## 2026-12-19 — M8.10: Two-column ideas grid + star loading animation

- Wide layouts show the five idea cards two per row (IdeaGrid with a pre-paired `[IdeaPair]` model built in Rust; the wide column is 680px). Odd rows are real pairs rather than hidden placeholders (the hidden-row approach reserved their height and left a gap). The grid falls back to the single-column list when no pairs are set, and VideoCard no longer forces `width: 100%` (that overflowed the second column). Verified at 1920x1080 offscreen: 0/1, 2/3, then 4 alone.
- New MD3 Expressive-style `LoadingStar` component (components.slint): a four-point star that pulses (size wave), rotates, and is orbited by two smaller stars, driven by a 50 ms timer (no event-loop dependency; works on Android). Used in the ideas loading state, the plan-writing state, and beside the narrated-explainer / compile status lines. Verified centered above the loading text in an offscreen render.

## 2026-12-19 — M8.11: Wide ideas grid fills the pane; ragged rows fixed

- The two-column ideas grid now stretches across the whole right pane (the previous 680px cap left big empty margins; the user asked for full remaining width). Column width is computed from the WINDOW width in the root, `(root.width - 576px) / 2` (rail 80 + panel 360 + paddings 96 + gap 16), and passed down as a plain length - deriving it from `parent.width` inside the row caused a documented Slint binding loop (flickable content-width feeds back from row min-width), and a ListView variant collapsed its rows. Verified at 1920x1080: two 672px columns with matching 48px margins, no overflow.
- Ragged rows fixed along the way: thumbnails use `image-fit: cover` (no letterboxing), cards in a row share the row height, and a lone fifth card keeps column width instead of spanning both columns.

## 2026-12-19 — M8.12: Wide grid fills pane, scrolling restored, loader centered, panel radius

- The wide ideas view is a ScrollView again (it had become a plain column in M8.11, so content below the fold was unreachable). Its `content-width` is now a plain number from the window width (`root.width - 488px`) instead of `self.width`, which was the binding-loop source; card column widths are likewise derived from the window width at the root and passed down. Verified at 1920x1080: two 672px columns fill the pane edge-to-edge with a visible scrollbar, no overflow.
- The LoadingStar + "Thinking up ideas…" block is now absolutely centered in its container (explicit geometry) instead of relying on layout alignment, which left it right-of-center. Same for the plan-writing loader.
- The wide left form panel now has `border-radius: 16px` + clip, matching the right-hand panels/cards.

## 2026-12-19 — M8.13: Dynamic GridLayout for wide ideas (no hardcoded widths)

- Replaced the hand-computed column width `(root.width - 576px) / 2` with Slint's own `GridLayout`: cards are placed by computed col/row (`mod(idx,2)` / `floor(idx/2)`) and the layout distributes the available width equally. The wide branch is back to the standard `content-width: self.width` ScrollView pattern; no arithmetic on window size or panel widths remains in the ideas layout. Two columns only at width >= 1150 (tablet widths keep the single column). Verified at 1920x1080: equal columns fill the pane with matching margins, vertical scrollbar only, no horizontal overflow.

## 2026-12-19 — M8.14: Bundled ffmpeg for desktop builds (AppImage + Windows exe)

- Desktop video composition needs ffmpeg; it is now supplied with the build instead of required on the system. `find_ffmpeg` searches, in order: $IDEABOX_FFMPEG, next to the executable (and `lib/ideabox/` under it), inside an AppImage (`$APPDIR`), then PATH. The error message when nothing is found says to install ffmpeg or set `IDEABOX_FFMPEG`.
- `scripts/build-appimage.sh` builds the release binary and packs it with a static ffmpeg into `dist/IdeaBox-<version>-x86_64.AppImage` (verified: extracted AppImage starts and stays in its event loop). `.github/workflows/desktop-builds.yml` produces the same AppImage plus a Windows zip (`ideabox.exe` + `ffmpeg.exe`) on manual dispatch or `v*` tags. Local build outputs (`dist/`, `tools/`) are gitignored; no binaries are committed.

## 2026-12-19 — M8.15: Pollinations fallback on quota exhaustion + FLUX_STEPS knob

- When the Workers AI daily allocation is used up, /image now tries the free Pollinations fallback (two attempts, 20 s timeout each) before reporting `ai_quota`, instead of failing every shot immediately (M8.6 behaviour) or hanging (pre-M8.6). Pollinations intermittently answers 402 from Cloudflare egress IPs, so this is best-effort.
- FLUX steps are now tunable via the `FLUX_STEPS` dashboard variable (default 8): 4 steps roughly halves the Neuron cost per image (~58 vs ~96), doubling the free daily image count at some quality cost.

## M8.16 — Quota-proof imagery: SVG illustrations (Qwen) + Commons photo fallback

- Problem: when the Workers AI daily quota (10,000 Neurons) is exhausted, FLUX image generation fails and the Pollinations fallback intermittently 402s from Cloudflare egress — storyboards ended up with empty frames and a dead-end "quota used up" status.
- `/scenes` v5: every shot now carries a `searchQuery` (3–6 concrete keywords written by the script model) alongside its generation prompt, so a real photograph can be matched even when generation is unavailable.
- `/image`: restored a Wikimedia Commons photo fallback inside the Worker, now explicit (`source: "photo"`), matched by the shot's `searchQuery`, ranked by orientation aspect, EXIF-oriented 1600px thumbs. Verified live: 1920×2560 JPEG returned in ~4 s while the AI quota was dead.
- New `/svg` endpoint: gpt-oss/Qwen write flat-vector SVG *code* (text — Groq tokens, not Neurons), rasterized on-device with pure-Rust resvg. Style presets pin a five-colour palette each (cinematic/documentary/graphic); portrait 720×1280 / landscape 1280×720 viewBoxes; no text elements allowed. Preferred model is `qwen/qwen3-32b` via `SVG_MODEL` var in wrangler.toml (newer and stronger at SVG/code than gpt-oss), falling back to the GROQ_MODEL chain. Live-tested both model paths; Qwen SVG rasterizes correctly.
- App image chain (`fetch_shot_image_bytes`): generated raster (Workers AI/FLUX, Pollinations fallback inside Worker) → SVG illustration (script model + on-device resvg) → keyword-matched Commons photo. Both generate and per-shot regenerate paths use it.
- User notification: the first quota detection raises a snackbar ("Daily AI quota reached — illustrations will be generated as SVG") and the status line switches to "Daily AI quota reached — generating SVG illustrations instead…" instead of failing silently or stopping.
- Bug found and fixed during testing: resvg 0.38 leaves per-path absolute transforms unset until `Tree::postprocess()` runs — without it every path renders at a zero transform (completely blank PNG despite a correct parse). Rasterizer now postprocesses (text-to-paths enabled, harmless since generated SVGs must not contain text).
- Voices-first ordering kept from M8.15-era fix: narration is recorded before imagery, so audio completes even when image sources are degraded.
- Docs check (user prompt): consulted upstream Slint layout docs — `column-count` on GridLayout is a newer-edition feature not present in Slint 1.19 (compiler rejects it); explicit `col:`/`row:` placement with `Math.mod`/`Math.floor` is the documented 1.19 pattern and was kept. Wide ideas grid re-verified at 1920×1080: equal columns, no horizontal overflow.
- Android debug APK builds clean with the resvg dependency (pure Rust, no native libs). On-device end-to-end SVG generation not re-verified this pass (phone unreachable over ADB); Worker SVG + host rasterizer verified live.

## M8.17 — Fix stuck compile, constrain photo fallback, real M3 loading indicator

Reported from device screenshot: generation stuck at "Preparing scenes…", SVGs never appeared, and the Commons fallback returned a PS2 logo and a browser screenshot for Interstellar shots.

- Root cause of missing SVGs: `/svg` was returning 502 `svg_invalid` live (reproduced 2/2). Reasoning models (Qwen3) spend the token budget on `<think>` blocks and truncate before `</svg>`. Fixes in Worker: `reasoning_effort: "low"` passthrough in `groqText`, strip `<think>`/`<thinking>` before extraction, raise SVG budget to 4000 tokens at temperature 0.5, repair truncated documents (keep complete elements, append `</svg>`), require ≥3 shapes, and rotate models across attempts (SVG_MODEL first, then the GROQ chain head). Verified live: 3/3 calls HTTP 200, valid XML, 27–35 shapes each, 2.5–4.7 s.
- Commons relevance constraints (the PS2-logo fix): candidates now carry their Commons titles; a photo is accepted only if (a) its title shares at least one significant query keyword (length ≥3, stopwords removed), (b) its title contains no banned content token — logo, screenshot, poster, cover, diagram, chart, graph, map, flag, emblem, sign, sticker, icon, button, label, drawing, illustration, painting, sketch, advertisement, banner, flyer, text, lettering — unless the shot query itself asks for it, and (c) it meets a resolution floor (≥1024px on the long side for the frame orientation). Search attempts run phrase → full keywords → 3 words → 2 words; ranking is by title-keyword score, then aspect fit, then megapixels. Verified live: "mission control room monitors" returned the real NASA Dryden mission-control photo; a trap query ("video game console evolution history") returned a component-cables photo instead of a logo. When nothing passes the gates the shot is left empty rather than filled with an off-topic image.
- Stuck compile: the composer was being started on half-generated storyboards (voices done, shots missing). Rust compile callback now preflights every scene's shot images on disk and refuses with a clear status + snackbar naming the scenes; VideoComposer throws a named exception on an undecodable shot image instead of dying mid-encode. Quota status wording now notes SVG illustrations were used where AI was unavailable.
- M3 Expressive loading indicator (m3.material.io/components/loading-indicator) replaces the custom LoadingStar: implemented from the MDC-Android source — seven-shape morph sequence (soft burst → cookie → pentagon → pill → sunny → cookie → oval), 650 ms per shape, −90° start with 140°/shape rotation drift (50° constant + 90° extra; the spec's spring is approximated linearly), spec sizes 48dp container / 38dp indicator, primary tint uncontained and on-primary-container on primary-container when contained. Slint 1.19 notes: rotation is `transform-rotation` (no `rotation-angle`), Path viewbox is four numeric properties. All four call sites updated; verified in the offscreen render (ideas loading state shows the morphing shape).
- Host build, Android debug APK build, and Worker deploy (version 3822a653) all clean. On-device regeneration still to be confirmed by the user (phone unreachable over ADB this pass).

## M8.18 — Fix /scenes 500 (Worker), on-device E2E verified with SVG fallback, snackbar wrap

- Incident: after M8.17, `Create storyboard` failed everywhere with "Generator hiccup — could not write shots"; live `/scenes` returned HTTP 500 Cloudflare error 1101. `wrangler tail` showed `ReferenceError: reasoningEffort is not defined` in `groqChat` — the previous patch's first-match replace put the new `reasoning_effort` field into `groqChat` (which has no such parameter) instead of `groqText`. Removed it from `groqChat` and added it to the `groqText` body. Deployed (version 027b34ab); `/scenes` verified 200 (5 scenes × 3 shots, 4.1 s) and `/svg` verified 200 (23 shapes, 1.3 s); `/scenes` with the app's actual teaser payload + full hook also verified 200.
- On-device end-to-end verified over Wi-Fi ADB (phone connected): search Interstellar → 5 ideas with YouTube references → Build this idea → plan → Create storyboard with Workers AI image quota exhausted. Result: snackbar announced "Daily AI quota reached — illustrations will be generated as SVG", voices recorded, and all scenes received flat-vector SVG illustrations in the cinematic palette (navy/gold; black-hole accretion disk, astronaut, equation bars) rendered on-device by resvg. Some shots where SVG/photo fallbacks failed stayed empty and are regeneratable per-shot.
- Snackbar (components.slint) previously fixed 48px height with single-line unwrapped text, clipping long quota messages at the right edge. Now wraps (`wrap: word-wrap`, `horizontal-stretch: 1`, `min-width: 0`) with dynamic height (`height: layout.preferred-height`, `min-height: 48px`, vertical padding 12px, clip). Verified in the offscreen renderer at phone width with the long quota text: two lines, no clipping.
- Android debug APK rebuilt (resvg + M3 loading indicator + wrapped snackbar) and reinstalled on device; app relaunch shows the saved Interstellar plan in Recent and as the first "Try a topic" card.

## M8.19 — Voice gender fix, neural TTS provider chain, SVG illustration quality

- Male voice bug: with the Workers AI daily quota exhausted, both "male" and "female" fell through to Google Translate TTS, which has a single female-leaning voice (verified: identical bytes, identical median F0 ~203 Hz). `/tts` now orders providers: OpenAI (only if a key exists) -> Groq Orpheus -> Microsoft Edge neural -> Workers AI Aura -> Google. Male requests use explicit male voices (Orpheus `daniel`, Aura-1 `arcas`) instead of Aura-1's default; female requests use Orpheus `hannah` / Aura-2 `thalia`. Successful neural takes are KV-cached per voice+text (the robotic Google fallback never is).
- Live findings: Groq Orpheus needs a one-time org terms acceptance (console.groq.com/playground?model=canopylabs/orpheus-v1-english) before it serves; the Edge read-aloud endpoint answers 403 from Cloudflare egress even with the Edge origin headers and Sec-MS-GEC token; Aura remains quota-blocked until 00:00 UTC. All failures fall through safely, so the voice improves automatically once terms are accepted or quota resets.
- SVG quality: replaced the thin prompt with a full editorial-illustration brief (exact output-format contract, allowed/forbidden elements, per-style art direction with a fixed 5-color palette, back-to-front composition and value-structure rules, no-faces/no-text rules) plus an embedded reference illustration as a quality benchmark. Added a case-preserving SVG normalizer (strip fences/think blocks/comments/text/CSS, escape stray ampersands, self-close primitives, balance truncated tags) - a lowercased closing tag (`</lineargradient>`) was silently killing resvg parses. Added degenerate-art rejection (bullseye of stacked ellipses, fewer than 3 primitive types, under 3 fill colors, more than 70 shapes) so bad generations retry instead of shipping. `/svg` results are KV-cached per prompt/style/orientation.
- SVG_MODEL updated to qwen/qwen3.8-27b (qwen3-32b no longer serves); the Groq chain now retries the preferred model once on HTTP 429 before falling back. Verified live: Qwen 25-shape black-hole scene, gpt-oss-120b clock and seaside scenes rasterized on-device and inspected - no bullseyes, readable heroes, palette respected.

## M8.20 — Android launcher icon (was the default droid)

- The generated AndroidManifest.xml had no android:icon (cargo-apk2 only emits what Cargo.toml metadata declares), so launchers showed the stock droid placeholder.
- Added `android-res/` (referenced via `resources = "android-res"`): legacy launcher PNGs (48/72/96/144/192) rasterized from ui/assets/app-icon.svg with resvg, an adaptive icon for API 26+ (gradient background drawable + rocket/gift-box foreground at the 66% safe zone, 108/162/216/324/432), and `icon = "@mipmap/ic_launcher"` in the application metadata.
- Verified in the built APK with aapt2 badging (application icon resolves to the mipmap set) and on the connected phone: the app drawer now shows the IdeaBox logo instead of the droid placeholder.
