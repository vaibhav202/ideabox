//! Idea Machine library: Slint UI wiring shared by the desktop binary
//! (`src/main.rs`) and the Android activity entry point below.
//!
//! The Slint UI in `ui/` mirrors the Penpot mock screens (Create, package
//! results with Titles/Description/Tags tabs, Library, History) in both
//! light and dark Tonal Spot themes. Headings use the embedded Outfit
//! font (imported at compile time in `ui/app.slint`); body/label text uses
//! the system sans. Package generation is currently template-based; the
//! InnerTube-backed generator is a later milestone.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use slint::{ModelRc, SharedString, VecModel};

slint::include_modules!();

const ANGLE_NAMES: [&str; 3] = ["Explainer", "Review", "Theory"];

const TONE_NAMES: [&str; 5] = ["Creative", "Formal", "Expressive", "Curious", "Analytical"];

#[derive(Clone)]
struct Package {
    topic: String,
    topic_upper: String,
    meta: String,
    tone: String,
    title: String,
    description: String,
    hashtags: Vec<String>,
    mood: i32,
    source: &'static str,
}

/// Builds the offline template tone packages for `topic`
/// (0 = Song, 1 = Film; angle 0..=2): Creative, Formal, Expressive,
/// Curious, Analytical — one title each.
fn generate_tone_packages(topic: &str, topic_type: i32, angle: i32, mood: i32) -> Vec<Package> {
    let topic = topic.trim();
    let angle_name = ANGLE_NAMES
        .get(angle as usize)
        .copied()
        .unwrap_or("Explainer");
    let kind = if topic_type == 0 { "Song" } else { "Film" };
    let is_song = topic_type == 0;

    let specs: [(&str, String, String); 5] = [
        (
            "Creative",
            if is_song {
                format!("{topic}: The Song That Paints in Sound")
            } else {
                format!("{topic}: A Universe Hiding in Plain Sight")
            },
            format!(
                "A fresh, imaginative take on {topic} — what makes it unforgettable, \
                 the moments that linger, and why it keeps finding new audiences."
            ),
        ),
        (
            "Formal",
            format!("{topic} Explained: Origins, Structure and Lasting Impact"),
            format!(
                "A structured breakdown of {topic}: its origins, how it is put \
                 together, and the lasting impact it has made on its audience and genre."
            ),
        ),
        (
            "Expressive",
            if is_song {
                format!("Why {topic} Still Makes Us Feel Everything")
            } else {
                format!("Why {topic} Still Moves Us Years Later")
            },
            format!(
                "An emotional deep-dive into {topic} — the feelings it stirs, \
                 the moments that stay with you, and why it still resonates years later."
            ),
        ),
        (
            "Curious",
            format!("What {topic} Is Really Trying to Say"),
            format!(
                "What is {topic} really trying to say? We unpack its hidden meanings, \
                 symbolism and the questions it leaves open for viewers to argue about."
            ),
        ),
        (
            "Analytical",
            if is_song {
                format!("{topic} Deconstructed: Lyrics, Melody and Subtext")
            } else {
                format!("{topic} Deconstructed: Story, Craft and Subtext")
            },
            format!(
                "A detailed analysis of {topic}: its construction, craft and subtext — \
                 separating what truly works from what merely impresses."
            ),
        ),
    ];

    let topic_tag: String = topic.chars().filter(|c| c.is_alphanumeric()).collect();
    specs
        .into_iter()
        .map(|(tone, title, description)| {
            let mut hashtags = vec![
                format!("#{topic_tag}"),
                if is_song {
                    "#MusicExplained".to_string()
                } else {
                    "#FilmAnalysis".to_string()
                },
                format!("#{angle_name}"),
                "#YouTubeIdeas".to_string(),
            ];
            hashtags.dedup();
            Package {
                topic: topic.to_string(),
                topic_upper: topic.to_uppercase(),
                meta: format!("{kind} • {angle_name}"),
                tone: tone.to_string(),
                title,
                description,
                hashtags,
                mood,
                source: "Templates",
            }
        })
        .collect()
}

fn char_count(text: &str) -> i32 {
    i32::try_from(text.chars().count()).unwrap_or(i32::MAX)
}

#[derive(serde::Deserialize)]
struct RemoteSet {
    tone: Option<String>,
    title: Option<String>,
    titles: Option<Vec<String>>,
    description: String,
    hashtags: Vec<String>,
}

#[derive(serde::Deserialize)]
struct RemotePackage {
    sets: Option<Vec<RemoteSet>>,
    // Legacy single-package shape (pre-sets worker deployments).
    titles: Option<Vec<String>>,
    description: Option<String>,
    hashtags: Option<Vec<String>>,
}

enum FetchOutcome {
    Sets(Vec<Package>),
    Unconfigured,
    Failed(String),
}

/// Tries the hosted backend (`IDEABOX_BACKEND_URL` at build time) for
/// packages. Cold-start DNS/TLS and transient provider rate limits can
/// fail the first attempt, so retry briefly before reporting failure;
/// callers fall back to templates with a user-facing notice.
fn fetch_remote_package(topic: &str, topic_type: i32, angle: i32, mood: i32) -> FetchOutcome {
    if option_env!("IDEABOX_BACKEND_URL").is_none() {
        return FetchOutcome::Unconfigured;
    }
    let mut last = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(if attempt == 1 {
                800
            } else {
                2000
            }));
        }
        match try_fetch_remote_package(topic, topic_type, angle, mood) {
            Ok(sets) => return FetchOutcome::Sets(sets),
            Err(msg) => {
                if !msg.is_empty() {
                    last = msg;
                }
            }
        }
    }
    FetchOutcome::Failed(last)
}

fn user_message(error: &ureq::Error) -> String {
    match error {
        ureq::Error::Status(code, _) if *code == 429 || *code >= 500 => {
            "Generator is busy — showing offline templates".to_string()
        }
        ureq::Error::Status(..) => "Generator hiccup — showing offline templates".to_string(),
        _ => "No connection — showing offline templates".to_string(),
    }
}

// --- YouTube angles (/search) + title nudges (/nudge) -------------------

#[derive(Clone, Default, serde::Deserialize)]
struct RemoteAngle {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    reason: String,
    #[serde(default, rename = "sourceTitle")]
    source_title: String,
    #[serde(default)]
    title: String,
    #[serde(default, rename = "channelTitle")]
    channel_title: String,
    #[serde(default)]
    thumbnail: String,
}

#[derive(Default, serde::Deserialize)]
struct RemoteSearch {
    #[serde(default)]
    angles: Vec<RemoteAngle>,
    #[serde(default)]
    error: String,
}

#[derive(Default, serde::Deserialize)]
struct RemoteNudge {
    #[serde(default)]
    title: String,
}

fn kind_label(kind: &str) -> String {
    match kind {
        "proven" => "Video idea",
        "rising" => "Video idea",
        "untried" => "Video idea",
        "" => "Video idea",
        other => other,
    }
    .to_string()
}

fn search_error_message(error_field: &str) -> String {
    match error_field {
        "no_results" => "No videos found for that topic — try more specific words".into(),
        "youtube_quota" => "YouTube search budget used up for today — try again tomorrow".into(),
        "server_misconfigured" => "Video search isn't set up yet".into(),
        _ => "Search hiccup — check your connection and retry".into(),
    }
}

fn try_search_angles(topic: &str, topic_type: i32) -> Result<Vec<RemoteAngle>, String> {
    let Some(base) = option_env!("IDEABOX_BACKEND_URL") else {
        return Err(search_error_message("server_misconfigured"));
    };
    let body = serde_json::json!({
        "topic": topic.trim(),
        "type": match topic_type { 0 => "song", 1 => "film", _ => "topic" },
    });
    let resp = match ureq::post(&format!("{base}/search"))
        .timeout(std::time::Duration::from_secs(15))
        .send_json(body)
    {
        Ok(r) => r,
        Err(ureq::Error::Status(status, response)) => {
            let remote: RemoteSearch = response.into_json().unwrap_or_default();
            eprintln!("ideabox search returned HTTP {status}: {}", remote.error);
            if !remote.error.is_empty() {
                return Err(search_error_message(&remote.error));
            }
            return Err("Search hiccup — check your connection and retry".to_string());
        }
        Err(e) => {
            eprintln!("ideabox search request failed: {e:?}");
            return Err("No connection — search needs internet".to_string());
        }
    };
    let remote: RemoteSearch = match resp.into_json() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("ideabox search bad response: {e:?}");
            return Err("Search hiccup — check your connection and retry".to_string());
        }
    };
    if !remote.error.is_empty() {
        return Err(search_error_message(&remote.error));
    }
    if remote.angles.is_empty() {
        return Err(search_error_message("no_results"));
    }
    Ok(remote.angles)
}

fn fetch_angles(topic: &str, topic_type: i32) -> Result<Vec<RemoteAngle>, String> {
    let mut last = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(if attempt == 1 {
                800
            } else {
                2000
            }));
        }
        match try_search_angles(topic, topic_type) {
            Ok(angles) => return Ok(angles),
            Err(msg) => {
                // Quota/config failures won't heal with retries.
                if msg.contains("budget used up") || msg.contains("isn't set up") {
                    return Err(msg);
                }
                last = msg;
            }
        }
    }
    Err(last)
}

/// Downloads + decodes a thumbnail to raw RGBA pixels. `slint::Image` is
/// not Send, so pixels cross threads and the image is built on the
/// event-loop thread in `apply_angle`.
fn fetch_thumbnail(url: &str) -> Option<(u32, u32, Vec<u8>)> {
    use std::io::Read as _;
    if url.is_empty() {
        return None;
    }
    let resp = ureq::get(url)
        .timeout(std::time::Duration::from_secs(10))
        .call()
        .ok()?;
    let mut bytes = Vec::new();
    resp.into_reader().read_to_end(&mut bytes).ok()?;
    let img = image::load_from_memory(&bytes).ok()?.to_rgba8();
    Some((img.width(), img.height(), img.into_raw()))
}

/// Groups idea cards into pairs for the wide two-column grid.
fn build_idea_pairs(ideas: &[IdeaRow]) -> Vec<IdeaPair> {
    ideas
        .chunks(2)
        .map(|chunk| IdeaPair {
            left: chunk[0].clone(),
            right: chunk.get(1).cloned().unwrap_or_else(|| chunk[0].clone()),
            has_right: chunk.len() > 1,
        })
        .collect()
}

fn build_idea_rows(angles: &[RemoteAngle], thumbs: &[Option<(u32, u32, Vec<u8>)>]) -> Vec<IdeaRow> {
    angles
        .iter()
        .enumerate()
        .map(|(i, angle)| {
            let thumbnail = match thumbs.get(i).and_then(Option::as_ref) {
                Some((w, h, raw)) => {
                    let mut buf = slint::SharedPixelBuffer::<slint::Rgba8Pixel>::new(*w, *h);
                    buf.make_mut_bytes().copy_from_slice(raw);
                    slint::Image::from_rgba8(buf)
                }
                None => slint::Image::default(),
            };
            IdeaRow {
                angle: kind_label(&angle.kind).into(),
                title: angle.title.clone().into(),
                reason: angle.reason.clone().into(),
                reference: if angle.source_title.is_empty() {
                    "".into()
                } else {
                    format!(
                        "Inspired by: {} · {}",
                        angle.source_title, angle.channel_title
                    )
                    .into()
                },
                thumbnail,
            }
        })
        .collect()
}

/// Offline nudge: "shorter" trims at a word boundary; anything else keeps
/// the title (the AI path does the real rewriting when online).
fn template_nudge(title: &str, nudge: &str) -> String {
    let trimmed = title.trim();
    if nudge.to_lowercase().contains("short") && trimmed.chars().count() > 55 {
        let mut out = String::new();
        for word in trimmed.split_whitespace() {
            if out.chars().count() + word.chars().count() + 1 > 52 {
                break;
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(word);
        }
        out
    } else {
        trimmed.to_string()
    }
}

fn fetch_nudge(title: &str, nudge: &str) -> String {
    let Some(base) = option_env!("IDEABOX_BACKEND_URL") else {
        return template_nudge(title, nudge);
    };
    let body = serde_json::json!({ "title": title, "nudge": nudge });
    match ureq::post(&format!("{base}/nudge"))
        .timeout(std::time::Duration::from_secs(15))
        .send_json(body)
    {
        Ok(r) => match r.into_json::<RemoteNudge>() {
            Ok(v) if !v.title.trim().is_empty() => v.title.trim().chars().take(100).collect(),
            _ => template_nudge(title, nudge),
        },
        Err(e) => {
            eprintln!("ideabox nudge failed: {e:?}");
            template_nudge(title, nudge)
        }
    }
}

fn try_fetch_remote_package(
    topic: &str,
    topic_type: i32,
    angle: i32,
    mood: i32,
) -> Result<Vec<Package>, String> {
    let Some(base) = option_env!("IDEABOX_BACKEND_URL") else {
        return Err(String::new());
    };
    let kind = if topic_type == 0 { "Song" } else { "Film" };
    let angle_name = ANGLE_NAMES
        .get(angle as usize)
        .copied()
        .unwrap_or("Explainer");
    let mood_name = ["space mystery", "golden hour", "neon city"]
        .get(mood as usize)
        .copied()
        .unwrap_or("space mystery");
    let body = serde_json::json!({
        "topic": topic.trim(),
        "type": if topic_type == 0 { "song" } else { "film" },
        "angle": angle_name.to_lowercase(),
        "mood": mood_name,
    });
    let resp = match ureq::post(&format!("{base}/generate"))
        .timeout(std::time::Duration::from_secs(12))
        .send_json(body)
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("ideabox backend request failed: {e:?}");
            return Err(user_message(&e));
        }
    };
    let status = resp.status();
    let remote: RemotePackage = match resp.into_json() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("ideabox backend bad response (status {status}): {e:?}");
            return Err("Generator hiccup — showing offline templates".to_string());
        }
    };

    let templates = generate_tone_packages(topic, topic_type, angle, mood);
    // Accept both the current `sets` shape and the legacy single-package
    // shape (its 3 titles become the first three tone packages).
    let raw_sets: Vec<RemoteSet> = match remote.sets {
        Some(sets) if !sets.is_empty() => sets,
        _ => match (remote.titles, remote.description, remote.hashtags) {
            (Some(titles), Some(description), Some(hashtags)) => titles
                .into_iter()
                .take(3)
                .enumerate()
                .map(|(i, t)| RemoteSet {
                    tone: Some(TONE_NAMES[i].to_string()),
                    title: Some(t),
                    titles: None,
                    description: description.clone(),
                    hashtags: hashtags.clone(),
                })
                .collect(),
            _ => Vec::new(),
        },
    };

    let mut sets = Vec::new();
    for (i, rs) in raw_sets.into_iter().take(5).enumerate() {
        let template = &templates[i % templates.len()];
        let title_raw = rs
            .title
            .or_else(|| {
                rs.titles.and_then(|mut v| {
                    if v.is_empty() {
                        None
                    } else {
                        Some(v.remove(0))
                    }
                })
            })
            .unwrap_or_default();
        let title: String = title_raw.trim().chars().take(100).collect();
        if title.is_empty() || rs.description.trim().is_empty() {
            continue;
        }
        let mut hashtags: Vec<String> = rs
            .hashtags
            .into_iter()
            .map(|t| t.trim().to_string())
            .filter(|t| {
                t.len() > 1
                    && t.starts_with('#')
                    && t[1..].chars().all(|c| c.is_alphanumeric() || c == '_')
            })
            .take(8)
            .collect();
        if hashtags.is_empty() {
            hashtags = template.hashtags.clone();
        }
        let tone = match &rs.tone {
            Some(t) if TONE_NAMES.contains(&t.as_str()) => t.clone(),
            _ => TONE_NAMES[i % TONE_NAMES.len()].to_string(),
        };
        sets.push(Package {
            topic: topic.trim().to_string(),
            topic_upper: topic.trim().to_uppercase(),
            meta: format!("{kind} • {angle_name}"),
            tone,
            title,
            description: rs.description.trim().to_string(),
            hashtags,
            mood,
            source: "AI",
        });
    }
    if sets.is_empty() {
        return Err("Generator hiccup — showing offline templates".to_string());
    }
    Ok(sets)
}

/// Applies one package set (remote AI or template) to the window.
fn apply_set(ui: &AppWindow, package: &Package) {
    ui.set_pkg_topic(package.topic.clone().into());
    ui.set_pkg_topic_upper(package.topic_upper.clone().into());
    ui.set_pkg_meta(format!("{} • {}", package.meta, package.source).into());
    ui.set_pkg_meta_upper(package.meta.to_uppercase().into());
    ui.set_mood(package.mood);
    ui.set_pkg_title(package.title.clone().into());
    ui.set_description_len(char_count(&package.description));
    ui.set_hashtag_count(i32::try_from(package.hashtags.len()).unwrap_or(i32::MAX));
    ui.set_hashtags_text(package.hashtags.join(" ").into());
    ui.set_description(package.description.clone().into());
    let tags: Vec<SharedString> = package.hashtags.iter().cloned().map(Into::into).collect();
    ui.set_hashtags(ModelRc::new(VecModel::from(tags)));
    ui.set_has_package(true);
    ui.set_package_loading(false);
}

/// Creates the main window and wires the host callbacks.
const SCALE_STEPS: [i32; 4] = [80, 100, 125, 150];

fn scale_pref_path() -> std::path::PathBuf {
    let base = dirs::data_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    base.join("ideabox").join("ui-scale.txt")
}

fn load_scale_percent() -> i32 {
    std::fs::read_to_string(scale_pref_path())
        .ok()
        .and_then(|text| text.trim().parse::<i32>().ok())
        .filter(|v| SCALE_STEPS.contains(v))
        .unwrap_or(100)
}

fn save_scale_percent(v: i32) {
    let path = scale_pref_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&path, v.to_string());
}

fn setup_window() -> AppWindow {
    let ui = AppWindow::new().expect("failed to create the main window");
    ui.set_desktop_build(cfg!(not(target_os = "android")));
    ui.set_ui_scale_percent(load_scale_percent());
    let weak_scale = ui.as_weak();
    ui.on_cycle_scale(move || {
        let Some(ui) = weak_scale.upgrade() else {
            return;
        };
        let current = ui.get_ui_scale_percent();
        let next = SCALE_STEPS
            .iter()
            .find(|&&v| v > current)
            .copied()
            .unwrap_or(SCALE_STEPS[0]);
        ui.set_ui_scale_percent(next);
        save_scale_percent(next);
        ui.set_snackbar_text(format!("Display scale {next}% — restart IdeaBox to apply").into());
        ui.set_snackbar_visible(true);
    });

    let generation = Arc::new(AtomicU32::new(0));
    let sets_state: Arc<std::sync::Mutex<Vec<Package>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let weak = ui.as_weak();
    let state_gen = sets_state.clone();
    ui.on_generate(move |topic, topic_type, angle, mood| {
        let generation = generation.clone();
        let state = state_gen.clone();
        let weak = weak.clone();
        std::thread::spawn(move || {
            let variant = generation.fetch_add(1, Ordering::Relaxed);
            let template_sets = |_from: u32| -> Vec<Package> {
                generate_tone_packages(&topic, topic_type, angle, mood)
            };
            let (sets, notice) = match fetch_remote_package(&topic, topic_type, angle, mood) {
                FetchOutcome::Sets(sets) => (sets, None),
                FetchOutcome::Unconfigured => (template_sets(variant), None),
                FetchOutcome::Failed(msg) => (template_sets(variant), Some(msg)),
            };
            let rows: Vec<PackageRow> = sets
                .iter()
                .map(|p| PackageRow {
                    tone: p.tone.clone().into(),
                    title: p.title.clone().into(),
                    description: p.description.clone().into(),
                    hashtags_text: p.hashtags.join(" ").into(),
                })
                .collect();
            {
                let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
                *guard = sets.clone();
            }
            let first = sets.into_iter().next().expect("at least one set");
            let _ = slint::invoke_from_event_loop(move || {
                let Some(ui) = weak.upgrade() else {
                    return;
                };
                apply_set(&ui, &first);
                ui.set_packages(ModelRc::new(VecModel::from(rows)));
                ui.set_selected_package(0);
                if let Some(msg) = notice {
                    ui.set_snackbar_text(msg.into());
                    ui.set_snackbar_visible(true);
                }
            });
        });
    });

    let weak_select = ui.as_weak();
    ui.on_select_set(move |index| {
        let Some(ui) = weak_select.upgrade() else {
            return;
        };
        let guard = sets_state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(pkg) = guard.get(index as usize) {
            apply_set(&ui, pkg);
        }
    });

    // YouTube ideas: five original cards with YouTube thumbnails as references.
    let angles_state: Arc<std::sync::Mutex<Vec<RemoteAngle>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let thumbs_state: Arc<std::sync::Mutex<Vec<Option<(u32, u32, Vec<u8>)>>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let weak_search = ui.as_weak();
    let angles_search = angles_state.clone();
    let thumbs_search = thumbs_state.clone();
    ui.on_search_angles(move |topic, topic_type| {
        let weak = weak_search.clone();
        let state = angles_search.clone();
        let thumb_state = thumbs_search.clone();
        let topic = topic.to_string();
        std::thread::spawn(move || match fetch_angles(&topic, topic_type) {
            Ok(angles) => {
                let thumbs: Vec<Option<(u32, u32, Vec<u8>)>> = angles
                    .iter()
                    .map(|a| fetch_thumbnail(&a.thumbnail))
                    .collect();
                *state.lock().unwrap_or_else(|p| p.into_inner()) = angles.clone();
                *thumb_state.lock().unwrap_or_else(|p| p.into_inner()) = thumbs.clone();
                let _ = slint::invoke_from_event_loop(move || {
                    let Some(ui) = weak.upgrade() else {
                        return;
                    };
                    ui.set_angles_loading(false);
                    ui.set_angle_sel(0);
                    let rows = build_idea_rows(&angles, &thumbs);
                    let pairs = build_idea_pairs(&rows);
                    ui.set_ideas(ModelRc::new(VecModel::from(rows)));
                    ui.set_idea_pairs(ModelRc::new(VecModel::from(pairs)));
                });
            }
            Err(msg) => {
                let _ = slint::invoke_from_event_loop(move || {
                    let Some(ui) = weak.upgrade() else {
                        return;
                    };
                    ui.set_angles_loading(false);
                    ui.set_show_angles(false);
                    ui.set_snackbar_text(msg.into());
                    ui.set_snackbar_visible(true);
                });
            }
        });
    });

    // Optional title tweak: update one selected idea without changing its source.
    let weak_nudge = ui.as_weak();
    let angles_nudge = angles_state.clone();
    let thumbs_nudge = thumbs_state.clone();
    ui.on_apply_nudge(move |nudge| {
        let weak = weak_nudge.clone();
        let state = angles_nudge.clone();
        let thumb_state = thumbs_nudge.clone();
        let nudge = nudge.to_string();
        std::thread::spawn(move || {
            let Some(ui) = weak.upgrade() else {
                return;
            };
            let sel = ui.get_angle_sel().clamp(0, 4) as usize;
            let title = {
                let guard = state.lock().unwrap_or_else(|p| p.into_inner());
                guard.get(sel).map(|a| a.title.clone())
            };
            let Some(title) = title else {
                let _ = slint::invoke_from_event_loop(move || {
                    if let Some(ui) = weak.upgrade() {
                        ui.set_nudge_busy(false);
                    }
                });
                return;
            };
            let new_title = fetch_nudge(&title, &nudge);
            let updated = {
                let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(a) = guard.get_mut(sel) {
                    a.title = new_title;
                }
                guard.clone()
            };
            let thumbs = thumb_state
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            let _ = slint::invoke_from_event_loop(move || {
                let Some(ui) = weak.upgrade() else {
                    return;
                };
                let rows = build_idea_rows(&updated, &thumbs);
                let pairs = build_idea_pairs(&rows);
                ui.set_ideas(ModelRc::new(VecModel::from(rows)));
                ui.set_idea_pairs(ModelRc::new(VecModel::from(pairs)));
                ui.set_nudge_busy(false);
            });
        });
    });

    // Projects store (Library board + Make plan).
    let projects_state: Arc<std::sync::Mutex<Vec<Project>>> =
        Arc::new(std::sync::Mutex::new(load_projects()));
    let current_state: Arc<std::sync::Mutex<Option<String>>> =
        Arc::new(std::sync::Mutex::new(None));
    let storyboard: Storyboard = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    {
        let guard = projects_state.lock().unwrap_or_else(|p| p.into_inner());
        push_board(&ui, &guard);
    }

    let weak_plan = ui.as_weak();
    let projects_plan = projects_state.clone();
    let current_plan = current_state.clone();
    let angles_plan = angles_state.clone();
    let storyboard_plan = storyboard.clone();
    ui.on_make_plan(move || {
        let Some(ui) = weak_plan.upgrade() else {
            return;
        };
        let sel = ui.get_angle_sel().clamp(0, 4) as usize;
        let angle = {
            let guard = angles_plan.lock().unwrap_or_else(|p| p.into_inner());
            guard.get(sel).cloned()
        };
        let Some(angle) = angle else {
            let w = weak_plan.clone();
            let _ = slint::invoke_from_event_loop(move || {
                if let Some(ui) = w.upgrade() {
                    ui.set_plan_loading(false);
                }
            });
            return;
        };
        let topic = ui.get_topic_text().to_string();
        let weak = weak_plan.clone();
        let projects = projects_plan.clone();
        let current = current_plan.clone();
        let storyboard_plan = storyboard_plan.clone();
        std::thread::spawn(move || {
            let (hook, outline, description, hashtags, notice) =
                fetch_plan(&topic, &angle.title, &angle.kind, &angle.source_title);
            let project = Project {
                id: now_millis().to_string(),
                topic: topic.clone(),
                angle_kind: angle.kind.clone(),
                source_title: angle.source_title.clone(),
                title: angle.title.clone(),
                hook,
                outline: outline.into_iter().map(|s| (s, false)).collect(),
                description,
                hashtags,
                orientation: "landscape".into(),
                voice: "female".into(),
                style: "cinematic".into(),
                target: "teaser".into(),
                updated_at: now_millis(),
            };
            {
                let mut guard = projects.lock().unwrap_or_else(|p| p.into_inner());
                guard.push(project.clone());
                save_projects(&guard);
            }
            *current.lock().unwrap_or_else(|p| p.into_inner()) = Some(project.id.clone());
            let _ = slint::invoke_from_event_loop(move || {
                let Some(ui) = weak.upgrade() else {
                    return;
                };
                apply_plan(&ui, &project, &storyboard_plan);
                {
                    let guard = projects.lock().unwrap_or_else(|p| p.into_inner());
                    push_board(&ui, &guard);
                }
                if let Some(msg) = notice {
                    ui.set_snackbar_text(msg.into());
                    ui.set_snackbar_visible(true);
                }
            });
        });
    });

    let weak_open = ui.as_weak();
    let projects_open = projects_state.clone();
    let current_open = current_state.clone();
    let storyboard_open = storyboard.clone();
    ui.on_open_project(move |id| {
        let id = id.to_string();
        *current_open.lock().unwrap_or_else(|p| p.into_inner()) = Some(id.clone());
        let project = {
            let guard = projects_open.lock().unwrap_or_else(|p| p.into_inner());
            guard.iter().find(|p| p.id == id).cloned()
        };
        if let (Some(project), Some(ui)) = (project, weak_open.upgrade()) {
            apply_plan(&ui, &project, &storyboard_open);
        }
    });

    // Library edit mode: select ideas individually or all, then delete.
    let weak_le = ui.as_weak();
    let projects_le = projects_state.clone();
    ui.on_library_edit_toggled(move || {
        let Some(ui) = weak_le.upgrade() else {
            return;
        };
        let editing = !ui.get_library_editing();
        ui.set_library_editing(editing);
        if !editing {
            library_selection()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clear();
        }
        let guard = projects_le.lock().unwrap_or_else(|p| p.into_inner());
        push_board(&ui, &guard);
    });

    let weak_ts = ui.as_weak();
    let projects_ts = projects_state.clone();
    ui.on_toggle_select(move |id| {
        {
            let mut selected = library_selection()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let id = id.to_string();
            if let Some(pos) = selected.iter().position(|s| s == &id) {
                selected.remove(pos);
            } else {
                selected.push(id);
            }
        }
        if let Some(ui) = weak_ts.upgrade() {
            let guard = projects_ts.lock().unwrap_or_else(|p| p.into_inner());
            push_board(&ui, &guard);
        }
    });

    let weak_sa = ui.as_weak();
    let projects_sa = projects_state.clone();
    ui.on_select_all(move || {
        {
            let guard = projects_sa.lock().unwrap_or_else(|p| p.into_inner());
            let mut selected = library_selection()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let all_selected = !guard.is_empty() && guard.iter().all(|p| selected.contains(&p.id));
            selected.clear();
            if !all_selected {
                selected.extend(guard.iter().map(|p| p.id.clone()));
            }
        }
        if let Some(ui) = weak_sa.upgrade() {
            let guard = projects_sa.lock().unwrap_or_else(|p| p.into_inner());
            push_board(&ui, &guard);
        }
    });

    let weak_ds = ui.as_weak();
    let projects_ds = projects_state.clone();
    let current_ds = current_state.clone();
    ui.on_delete_selected(move || {
        let ids = library_selection()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if ids.is_empty() {
            return;
        }
        {
            let mut guard = projects_ds.lock().unwrap_or_else(|p| p.into_inner());
            guard.retain(|p| !ids.iter().any(|id| id == &p.id));
            save_projects(&guard);
        }
        library_selection()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        {
            let mut current = current_ds.lock().unwrap_or_else(|p| p.into_inner());
            if current
                .as_ref()
                .is_some_and(|id| ids.iter().any(|s| s == id))
            {
                *current = None;
            }
        }
        if let Some(ui) = weak_ds.upgrade() {
            ui.set_library_editing(false);
            let guard = projects_ds.lock().unwrap_or_else(|p| p.into_inner());
            push_board(&ui, &guard);
        }
    });

    let projects_title = projects_state.clone();
    let current_title = current_state.clone();
    ui.on_plan_set_title(move |v| {
        let v = v.to_string();
        mutate_current(&projects_title, &current_title, move |p| p.title = v);
    });
    let projects_hook = projects_state.clone();
    let current_hook = current_state.clone();
    ui.on_plan_set_hook(move |v| {
        let v = v.to_string();
        mutate_current(&projects_hook, &current_hook, move |p| p.hook = v);
    });
    let projects_desc = projects_state.clone();
    let current_desc = current_state.clone();
    ui.on_plan_set_desc(move |v| {
        let v = v.to_string();
        mutate_current(&projects_desc, &current_desc, move |p| p.description = v);
    });
    let projects_tags = projects_state.clone();
    let current_tags = current_state.clone();
    ui.on_plan_set_tags(move |v| {
        let v = v.to_string();
        mutate_current(&projects_tags, &current_tags, move |p| {
            p.hashtags = v
                .split(|c: char| c.is_whitespace() || c == ',')
                .filter(|t| t.starts_with('#') && t.len() > 1)
                .map(|t| t.to_string())
                .collect();
        });
    });
    let projects_oe = projects_state.clone();
    let current_oe = current_state.clone();
    ui.on_outline_edited(move |idx, text| {
        let text = text.to_string();
        let i = idx.max(0) as usize;
        mutate_current(&projects_oe, &current_oe, move |p| {
            if let Some(row) = p.outline.get_mut(i) {
                row.0 = text;
            }
        });
    });
    let weak_ot = ui.as_weak();
    let projects_ot = projects_state.clone();
    let current_ot = current_state.clone();
    ui.on_outline_toggled(move |idx| {
        let i = idx.max(0) as usize;
        mutate_current(&projects_ot, &current_ot, move |p| {
            if let Some(row) = p.outline.get_mut(i) {
                row.1 = !row.1;
            }
        });
        if let Some(ui) = weak_ot.upgrade() {
            let id = current_ot.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let guard = projects_ot.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(p) = guard.iter().find(|p| Some(&p.id) == id.as_ref()) {
                apply_outline(&ui, p);
            }
            push_board(&ui, &guard);
        }
    });
    let weak_oa = ui.as_weak();
    let projects_oa = projects_state.clone();
    let current_oa = current_state.clone();
    ui.on_outline_all(move || {
        mutate_current(&projects_oa, &current_oa, |p| {
            let mark = !(!p.outline.is_empty() && p.outline.iter().all(|(_, done)| *done));
            for row in &mut p.outline {
                row.1 = mark;
            }
        });
        if let Some(ui) = weak_oa.upgrade() {
            let id = current_oa.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let guard = projects_oa.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(p) = guard.iter().find(|p| Some(&p.id) == id.as_ref()) {
                apply_outline(&ui, p);
            }
            push_board(&ui, &guard);
        }
    });
    let weak_cp = ui.as_weak();
    let projects_cp = projects_state.clone();
    let current_cp = current_state.clone();
    ui.on_copy_plan(move || {
        let id = current_cp.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let text = {
            let guard = projects_cp.lock().unwrap_or_else(|p| p.into_inner());
            guard.iter().find(|p| Some(&p.id) == id.as_ref()).map(|p| {
                let steps: Vec<String> = p
                    .outline
                    .iter()
                    .enumerate()
                    .map(|(i, (t, done))| {
                        format!(
                            "{} {}. {}{}",
                            i + 1,
                            t,
                            if *done { " [done]" } else { "" },
                            ""
                        )
                    })
                    .collect();
                format!(
                    "{}\n\nHook: {}\n\nOutline:\n{}\n\n{}\n\n{}",
                    p.title,
                    p.hook,
                    steps.join("\n"),
                    p.description,
                    p.hashtags.join(" ")
                )
            })
        };
        if let (Some(text), Some(ui)) = (text, weak_cp.upgrade()) {
            ui.invoke_copy_text(text.into());
            ui.set_snackbar_text("Plan copied".into());
            ui.set_snackbar_visible(true);
        }
    });

    let weak_part = ui.as_weak();
    let projects_part = projects_state.clone();
    let current_part = current_state.clone();
    ui.on_copy_part(move |part| {
        let id = current_part
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let item = {
            let guard = projects_part.lock().unwrap_or_else(|p| p.into_inner());
            guard
                .iter()
                .find(|p| Some(&p.id) == id.as_ref())
                .map(|p| match part {
                    0 => (p.title.clone(), "Title"),
                    1 => (p.hook.clone(), "Hook"),
                    2 => (
                        p.outline
                            .iter()
                            .filter(|(_, done)| *done)
                            .enumerate()
                            .map(|(n, (t, _))| format!("{}. {}", n + 1, t))
                            .collect::<Vec<_>>()
                            .join("\n"),
                        "Outline",
                    ),
                    3 => (p.description.clone(), "Description"),
                    _ => (p.hashtags.join(" "), "Hashtags"),
                })
        };
        if let (Some((text, label)), Some(ui)) = (item, weak_part.upgrade()) {
            if text.is_empty() {
                if part == 2 {
                    ui.set_snackbar_text("No beats marked".into());
                    ui.set_snackbar_visible(true);
                }
            } else {
                ui.invoke_copy_text(text.into());
                ui.set_snackbar_text(format!("{label} copied").into());
                ui.set_snackbar_visible(true);
            }
        }
    });

    ui.on_copy_text(move |text| {
        copy_to_clipboard(text.as_str());
    });

    // Narrated explainer: shot script first (shown immediately), then one
    // voice clip per scene and one generated image per shot, saved under
    // media/<plan id>/ with scenes.json as the storyboard metadata.
    let weak_narr = ui.as_weak();
    let projects_narr = projects_state.clone();
    let current_narr = current_state.clone();
    let storyboard_narr = storyboard.clone();
    ui.on_narrate_video(move || {
        let id = current_narr
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let project = {
            let guard = projects_narr.lock().unwrap_or_else(|p| p.into_inner());
            guard.iter().find(|p| Some(&p.id) == id.as_ref()).cloned()
        };
        let (Some(project), Some(ui)) = (project, weak_narr.upgrade()) else {
            return;
        };
        if ui.get_narration_busy() {
            return;
        }
        ui.set_narration_busy(true);
        ui.set_narration_status("Writing the shot list…".into());
        // Assets are about to be replaced; any compiled video is stale.
        ui.set_video_ready(false);
        ui.set_video_status("".into());
        ui.set_scenes(ModelRc::new(VecModel::from(Vec::<SceneRow>::new())));
        {
            let mut guard = storyboard_narr.lock().unwrap_or_else(|p| p.into_inner());
            guard.clear();
        }
        let weak = weak_narr.clone();
        let storyboard = storyboard_narr.clone();
        std::thread::spawn(move || {
            let plan_id = project.id.clone();
            let report = {
                let weak = weak.clone();
                let storyboard = storyboard.clone();
                let plan_id = plan_id.clone();
                move |status: String, busy: bool| {
                    let scenes = storyboard.lock().unwrap_or_else(|p| p.into_inner()).clone();
                    let weak = weak.clone();
                    let plan_id = plan_id.clone();
                    let _ = slint::invoke_from_event_loop(move || {
                        if let Some(ui) = weak.upgrade() {
                            push_storyboard(&ui, &scenes, &plan_id);
                            ui.set_narration_status(status.into());
                            ui.set_narration_busy(busy);
                        }
                    });
                }
            };
            let remote = match fetch_scenes(&project) {
                Ok(scenes) => scenes,
                Err(msg) => {
                    report(msg, false);
                    return;
                }
            };
            // Clear assets from any previous script so a shorter new
            // script cannot leave orphan scene files the composer would
            // pick up later.
            if let Ok(entries) = std::fs::read_dir(media_dir(&plan_id)) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.starts_with("scene-") || name == "scenes.json" {
                        let _ = std::fs::remove_file(entry.path());
                    }
                }
            }
            let mut states: Vec<SceneState> = remote
                .iter()
                .map(|sc| SceneState {
                    narration: sc.narration.clone(),
                    shots: sc
                        .shots
                        .iter()
                        .enumerate()
                        .map(|(j, sh)| ShotState {
                            id: j as u32,
                            prompt: sh.prompt.clone(),
                            shot_type: sh.shot_type.clone(),
                            motion: sh.motion.clone(),
                            file: String::new(),
                            query: sh.search_query.clone(),
                            thumb: None,
                        })
                        .collect(),
                })
                .collect();
            {
                let mut guard = storyboard.lock().unwrap_or_else(|p| p.into_inner());
                *guard = states.clone();
            }
            write_scenes_json(&plan_id, &states);
            report("Shot list ready…".into(), true);

            let total = states.len();
            let total_shots: usize = states.iter().map(|s| s.shots.len()).sum();
            let orientation = project_orientation(&project);
            let voice = project_voice(&project);
            let style = project_style(&project);
            let size = if orientation == "portrait" {
                "1024x1536"
            } else {
                "1536x1024"
            };
            let seed = plan_seed(&plan_id);
            let mut audio_done = 0usize;
            let mut image_done = 0usize;
            let mut quota_out = false;
            for i in 0..total {
                let narration = states[i].narration.clone();
                report(
                    format!("Scene {} of {total}: recording the voice…", i + 1),
                    true,
                );
                match fetch_media(
                    "/tts",
                    serde_json::json!({ "text": narration, "voice": voice }),
                    60,
                ) {
                    Ok(bytes) => {
                        save_media(&plan_id, &format!("scene-{i}.mp3"), &bytes);
                        audio_done += 1;
                    }
                    Err(503) => {
                        // Server out of media (daily AI quota or missing
                        // key): every further call would fail too.
                        quota_out = true;
                        break;
                    }
                    Err(_) => {}
                }
                let shot_count = states[i].shots.len();
                for j in 0..shot_count {
                    let (shot_id, prompt, query) = {
                        let shot = &states[i].shots[j];
                        (shot.id, shot.prompt.clone(), shot.query.clone())
                    };
                    report(
                        format!("Painting shot {} of {total_shots}…", image_done + 1),
                        true,
                    );
                    let (fetched, quota_seen) = fetch_shot_image_bytes(
                        &prompt,
                        &query,
                        style,
                        size,
                        orientation,
                        seed,
                        quota_out,
                    );
                    if quota_seen && !quota_out {
                        // First sign the daily AI quota is gone: tell the
                        // user illustrations now come from SVG generation
                        // (script-model code, rasterized on-device).
                        quota_out = true;
                        report(
                            "Daily AI quota reached — generating SVG illustrations instead…"
                                .into(),
                            true,
                        );
                        let weak = weak.clone();
                        let _ = slint::invoke_from_event_loop(move || {
                            if let Some(ui) = weak.upgrade() {
                                ui.set_snackbar_text(
                                    "Daily AI quota reached — illustrations will be generated as SVG"
                                        .into(),
                                );
                                ui.set_snackbar_visible(true);
                            }
                        });
                    }
                    match fetched {
                        Some(bytes) => {
                            remove_shot_files(&plan_id, i, shot_id);
                            let name = shot_file(i, shot_id, &bytes);
                            save_media(&plan_id, &name, &bytes);
                            states[i].shots[j].file = name.clone();
                            states[i].shots[j].thumb = load_thumb(&media_dir(&plan_id).join(&name));
                            image_done += 1;
                            write_scenes_json(&plan_id, &states);
                            {
                                let mut guard =
                                    storyboard.lock().unwrap_or_else(|p| p.into_inner());
                                *guard = states.clone();
                            }
                            report(
                                format!("Painting shot {} of {total_shots}…", image_done),
                                true,
                            );
                        }
                        None => {}
                    }
                }
                write_scenes_json(&plan_id, &states);
            }
            write_pack(&plan_id, &project);
            let final_status = if audio_done == total && image_done == total_shots {
                format!("Ready: {total} scenes, {total_shots} shots with voice on this device")
            } else if quota_out {
                format!(
                    "Daily AI quota used up (resets 00:00 UTC) — {audio_done}/{total} voices, {image_done}/{total_shots} shots (SVG illustrations where AI was unavailable)"
                )
            } else if audio_done == 0 && image_done == 0 {
                "The server could not create voice or images right now".to_string()
            } else {
                format!(
                    "Partly ready: {audio_done}/{total} voices, {image_done}/{total_shots} shots"
                )
            };
            report(final_status, false);
        });
    });

    // Compile the downloaded scene assets into one MP4 on-device (Android
    // MediaCodec/MediaMuxer via the Java VideoComposer). A poller thread
    // mirrors the composer's static progress fields into the status line.
    let weak_cv = ui.as_weak();
    let projects_cv = projects_state.clone();
    let current_cv = current_state.clone();
    let composing = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    ui.on_compile_video(move || {
        let id = current_cv.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let project = {
            let guard = projects_cv.lock().unwrap_or_else(|p| p.into_inner());
            guard.iter().find(|p| Some(&p.id) == id.as_ref()).cloned()
        };
        let (Some(project), Some(ui)) = (project, weak_cv.upgrade()) else {
            return;
        };
        if composing.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let dir = media_dir(&project.id);
        let has_scenes = std::fs::read_dir(&dir)
            .map(|entries| {
                entries.flatten().any(|e| {
                    e.file_name().to_string_lossy().starts_with("scene-")
                        && e.file_name().to_string_lossy().ends_with(".mp3")
                })
            })
            .unwrap_or(false);
        if !has_scenes {
            composing.store(false, std::sync::atomic::Ordering::SeqCst);
            ui.set_video_ready(false);
            ui.set_video_status(
                "Create the narrated explainer first — scenes come before compiling".into(),
            );
            return;
        }
        // Compiling a half-generated storyboard can hang the composer,
        // so refuse until every scene has at least one shot image.
        let incomplete: Vec<String> = {
            let mut missing = Vec::new();
            if let Ok(entries) = std::fs::read_dir(&dir) {
                let names: Vec<String> = entries
                    .flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                let mut scene_numbers: Vec<u32> = Vec::new();
                for name in &names {
                    if let Some(idx) = name
                        .strip_prefix("scene-")
                        .and_then(|r| r.strip_suffix(".mp3"))
                    {
                        if let Ok(n) = idx.parse::<u32>() {
                            scene_numbers.push(n);
                        }
                    }
                }
                for n in scene_numbers {
                    let has_shot = names.iter().any(|name| {
                        name.starts_with(&format!("scene-{n}-shot-"))
                            || name == &format!("scene-{n}.jpg")
                            || name == &format!("scene-{n}.png")
                    });
                    if !has_shot {
                        missing.push(n.to_string());
                    }
                }
            }
            missing
        };
        if !incomplete.is_empty() {
            composing.store(false, std::sync::atomic::Ordering::SeqCst);
            ui.set_video_ready(false);
            let msg = format!(
                "Some scenes still have no shots (scene {}) — finish generating the storyboard, then make the video",
                incomplete.join(", ")
            );
            ui.set_video_status(msg.clone().into());
            ui.set_snackbar_text(msg.into());
            ui.set_snackbar_visible(true);
            return;
        }
        ui.set_video_busy(true);
        ui.set_video_ready(false);
        ui.set_video_status("Preparing scenes…".into());
        let weak_poll = weak_cv.clone();
        let composing_poll = composing.clone();
        std::thread::spawn(move || {
            while composing_poll.load(std::sync::atomic::Ordering::SeqCst) {
                std::thread::sleep(std::time::Duration::from_millis(800));
                if let Some((pct, label)) = composer_progress() {
                    let weak = weak_poll.clone();
                    let _ = slint::invoke_from_event_loop(move || {
                        if let Some(ui) = weak.upgrade() {
                            // The completion handler clears busy in the same
                            // task it writes the final status; never let a
                            // late poll overwrite that final message.
                            if ui.get_video_busy() {
                                ui.set_video_status(
                                    format!("Compiling video… {label} ({pct}%)").into(),
                                );
                            }
                        }
                    });
                }
            }
        });
        let weak = weak_cv.clone();
        let composing_done = composing.clone();
        let output = dir.join("video.mp4");
        // Identity of any previously compiled video, so a failed recompile
        // only restores Play when that file is untouched (a failed merge
        // can leave a partial MP4 at the same path).
        let prior_output = std::fs::metadata(&output)
            .ok()
            .and_then(|m| m.modified().ok().map(|t| (m.len(), t)));
        let orientation = project_orientation(&project);
        let title = project.title.clone();
        let hook = project.hook.clone();
        std::thread::spawn(move || {
            let result = android_compose_video(&dir, &output, orientation, &title, &hook);
            let output_ready = result.is_ok()
                || match (prior_output, std::fs::metadata(&output)) {
                    (Some((len, modified)), Ok(m)) => {
                        m.is_file() && m.len() == len && m.modified().ok() == Some(modified)
                    }
                    _ => false,
                };
            composing_done.store(false, std::sync::atomic::Ordering::SeqCst);
            let _ = slint::invoke_from_event_loop(move || {
                if let Some(ui) = weak.upgrade() {
                    ui.set_video_busy(false);
                    match result {
                        Ok(path) => {
                            ui.set_video_ready(true);
                            ui.set_video_status(format!("Video saved to {path}").into());
                            ui.set_snackbar_text("Video compiled".into());
                            ui.set_snackbar_visible(true);
                        }
                        Err(e) => {
                            ui.set_video_ready(output_ready);
                            ui.set_video_status(format!("Video compile failed: {e}").into());
                        }
                    }
                }
            });
        });
    });

    // Narrated-explainer options, persisted on the current plan.
    let projects_orient = projects_state.clone();
    let current_orient = current_state.clone();
    ui.on_orientation_edited(move |v| {
        mutate_current(&projects_orient, &current_orient, |p| {
            p.orientation = if v == 1 {
                "portrait".into()
            } else {
                "landscape".into()
            };
        });
    });
    let projects_voice = projects_state.clone();
    let current_voice = current_state.clone();
    ui.on_voice_edited(move |v| {
        mutate_current(&projects_voice, &current_voice, |p| {
            p.voice = if v == 1 {
                "male".into()
            } else {
                "female".into()
            };
        });
    });
    let projects_style = projects_state.clone();
    let current_style = current_state.clone();
    ui.on_style_edited(move |v| {
        mutate_current(&projects_style, &current_style, |p| {
            p.style = match v {
                1 => "documentary",
                2 => "graphic",
                _ => "cinematic",
            }
            .into();
        });
    });
    let projects_format = projects_state.clone();
    let current_format = current_state.clone();
    ui.on_format_edited(move |v| {
        mutate_current(&projects_format, &current_format, |p| {
            p.target = if v == 1 {
                "explainer".into()
            } else {
                "teaser".into()
            };
        });
    });

    // Storyboard editing: inline narration and per-shot actions. Every
    // change persists scenes.json so the composer sees it immediately.
    let weak_ne = ui.as_weak();
    let storyboard_ne = storyboard.clone();
    let current_ne = current_state.clone();
    ui.on_narration_edited(move |scene, text| {
        let id = current_ne.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let (Some(id), Some(ui)) = (id, weak_ne.upgrade()) else {
            return;
        };
        let mut guard = storyboard_ne.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(s) = guard.get_mut(scene.max(0) as usize) {
            s.narration = text.to_string();
            write_scenes_json(&id, &guard);
            push_storyboard(&ui, &guard, &id);
        }
    });

    let weak_sm = ui.as_weak();
    let storyboard_sm = storyboard.clone();
    let current_sm = current_state.clone();
    ui.on_shot_motion(move |scene, shot| {
        let id = current_sm.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let (Some(id), Some(ui)) = (id, weak_sm.upgrade()) else {
            return;
        };
        let mut guard = storyboard_sm.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(sh) = guard
            .get_mut(scene.max(0) as usize)
            .and_then(|s| s.shots.get_mut(shot.max(0) as usize))
        {
            sh.motion = match sh.motion.as_str() {
                "zoom-in" => "zoom-out",
                "zoom-out" => "pan-left",
                "pan-left" => "pan-right",
                _ => "zoom-in",
            }
            .into();
        }
        write_scenes_json(&id, &guard);
        push_storyboard(&ui, &guard, &id);
    });

    let weak_sro = ui.as_weak();
    let storyboard_sro = storyboard.clone();
    let current_sro = current_state.clone();
    ui.on_shot_remove(move |scene, shot| {
        let id = current_sro
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let (Some(id), Some(ui)) = (id, weak_sro.upgrade()) else {
            return;
        };
        let mut guard = storyboard_sro.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(s) = guard.get_mut(scene.max(0) as usize) {
            let pos = shot.max(0) as usize;
            if pos < s.shots.len() {
                let removed = s.shots.remove(pos);
                remove_shot_files(&id, scene.max(0) as usize, removed.id);
            }
        }
        write_scenes_json(&id, &guard);
        push_storyboard(&ui, &guard, &id);
    });

    let weak_sg = ui.as_weak();
    let storyboard_sg = storyboard.clone();
    let projects_sg = projects_state.clone();
    let current_sg = current_state.clone();
    ui.on_shot_regenerate(move |scene, shot| {
        let id = current_sg.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let Some(id) = id else { return };
        let (shot_id, prompt, query) = {
            let guard = storyboard_sg.lock().unwrap_or_else(|p| p.into_inner());
            match guard
                .get(scene.max(0) as usize)
                .and_then(|s| s.shots.get(shot.max(0) as usize))
            {
                Some(sh) => (sh.id, sh.prompt.clone(), sh.query.clone()),
                None => return,
            }
        };
        let project = {
            let guard = projects_sg.lock().unwrap_or_else(|p| p.into_inner());
            guard.iter().find(|p| p.id == id).cloned()
        };
        let Some(project) = project else { return };
        let Some(ui) = weak_sg.upgrade() else { return };
        ui.set_narration_status("Regenerating the shot…".into());
        let scene = scene.max(0) as usize;
        let orientation = project_orientation(&project).to_string();
        let style = project_style(&project).to_string();
        let weak_sg = weak_sg.clone();
        let storyboard_sg = storyboard_sg.clone();
        std::thread::spawn(move || {
            let size = if orientation == "portrait" {
                "1024x1536"
            } else {
                "1536x1024"
            };
            let (fetched, quota_seen) = fetch_shot_image_bytes(
                &prompt,
                &query,
                &style,
                size,
                &orientation,
                plan_seed(&id),
                false,
            );
            if quota_seen {
                let weak = weak_sg.clone();
                let _ = slint::invoke_from_event_loop(move || {
                    if let Some(ui) = weak.upgrade() {
                        ui.set_snackbar_text(
                            "Daily AI quota reached — illustration regenerated as SVG".into(),
                        );
                        ui.set_snackbar_visible(true);
                    }
                });
            }
            let Some(bytes) = fetched else {
                let weak = weak_sg.clone();
                let _ = slint::invoke_from_event_loop(move || {
                    if let Some(ui) = weak.upgrade() {
                        ui.set_narration_status("Could not regenerate the shot".into());
                    }
                });
                return;
            };
            remove_shot_files(&id, scene, shot_id);
            let name = shot_file(scene, shot_id, &bytes);
            save_media(&id, &name, &bytes);
            let thumb = load_thumb(&media_dir(&id).join(&name));
            let mut guard = storyboard_sg.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(s) = guard.get_mut(scene) {
                if let Some(sh) = s.shots.iter_mut().find(|sh| sh.id == shot_id) {
                    sh.file = name;
                    sh.thumb = thumb;
                }
            }
            write_scenes_json(&id, &guard);
            let scenes = guard.clone();
            drop(guard);
            let weak = weak_sg.clone();
            let _ = slint::invoke_from_event_loop(move || {
                if let Some(ui) = weak.upgrade() {
                    push_storyboard(&ui, &scenes, &id);
                    ui.set_narration_status("Shot regenerated".into());
                }
            });
        });
    });

    let weak_sp = ui.as_weak();
    let current_sp = current_state.clone();
    ui.on_share_pack(move || {
        let id = current_sp.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let Some(id) = id else { return };
        if let Err(e) = android_share_pack(&format!("ideabox-{id}.mp4")) {
            if let Some(ui) = weak_sp.upgrade() {
                ui.set_video_status(format!("Could not share the pack: {e}").into());
            }
        }
    });
    // Open/share the exported MP4 (Movies/IdeaBox/ideabox-<plan id>.mp4).
    let weak_ov = ui.as_weak();
    let current_ov = current_state.clone();
    ui.on_open_video(move || {
        let id = current_ov.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let (Some(id), Some(ui)) = (id, weak_ov.upgrade()) else {
            return;
        };
        if let Err(e) = android_open_video(&format!("ideabox-{id}.mp4")) {
            ui.set_video_status(format!("Could not open video: {e}").into());
        }
    });
    let weak_sv = ui.as_weak();
    let current_sv = current_state.clone();
    ui.on_share_video(move || {
        let id = current_sv.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let (Some(id), Some(ui)) = (id, weak_sv.upgrade()) else {
            return;
        };
        if let Err(e) = android_share_video(&format!("ideabox-{id}.mp4")) {
            ui.set_video_status(format!("Could not share video: {e}").into());
        }
    });

    ui
}

/// Desktop entry point used by `src/main.rs`.
pub fn run_desktop() {
    // The winit backend reads SLINT_SCALE_FACTOR once at startup; apply the
    // persisted display-scale preference before the first window is created.
    // (An explicit environment value always wins.)
    if std::env::var_os("SLINT_SCALE_FACTOR").is_none() {
        let percent = load_scale_percent();
        if percent != 100 {
            // SAFETY: called on the main thread before any other thread or
            // the Slint backend exists, so no concurrent env access races.
            unsafe {
                std::env::set_var("SLINT_SCALE_FACTOR", (percent as f32 / 100.0).to_string());
            }
        }
    }
    let ui = setup_window();
    {
        use slint::ComponentHandle;
        let theme = ui.global::<Theme>();
        apply_palettes(&theme, (0x67, 0x50, 0xA4), (0x62, 0x5B, 0x71));
    }
    ui.show().expect("failed to show the main window");
    slint::run_event_loop().expect("event loop failed");
}

// --- MD3 tonal palette generation -------------------------------------
//
// Roles are generated as CIE Lch tones (tone = L*) from the primary and
// secondary seeds, following the Tonal Spot scheme. Because every text/
// background pair sits at spec tone distances (e.g. on-primary T100 on
// primary T40), WCAG contrast holds by construction for any seed — unlike
// naive RGB mixing toward black/white, whose lightness steps drift with
// the seed hue. Neutral palettes reuse the primary hue at reduced chroma.

use palette::{FromColor, Lab, LabHue, Lch, LinSrgb, Srgb, Xyz};

const ROLE_COUNT: usize = 16;

/// Role order used everywhere below (matches `apply_palettes` setters):
/// primary, on-primary, primary-container, on-primary-container,
/// secondary-container, on-secondary-container, surface, on-surface,
/// on-surface-variant, surface-low, surface-container, surface-high,
/// outline, outline-variant, inverse-surface, inverse-on-surface.
const LIGHT_TONES: [(usize, f32); ROLE_COUNT] = [
    (0, 40.0),  // primary
    (0, 100.0), // on-primary
    (0, 90.0),  // primary-container
    (0, 10.0),  // on-primary-container
    (1, 90.0),  // secondary-container
    (1, 10.0),  // on-secondary-container
    (2, 99.0),  // surface
    (2, 10.0),  // on-surface
    (3, 30.0),  // on-surface-variant
    (2, 96.0),  // surface-low
    (2, 94.0),  // surface-container
    (2, 92.0),  // surface-high
    (3, 50.0),  // outline
    (3, 80.0),  // outline-variant
    (2, 20.0),  // inverse-surface
    (2, 95.0),  // inverse-on-surface
];

const DARK_TONES: [(usize, f32); ROLE_COUNT] = [
    (0, 80.0), // primary
    (0, 20.0), // on-primary
    (0, 30.0), // primary-container
    (0, 90.0), // on-primary-container
    (1, 30.0), // secondary-container
    (1, 90.0), // on-secondary-container
    (2, 6.0),  // surface
    (2, 90.0), // on-surface
    (3, 80.0), // on-surface-variant
    (2, 10.0), // surface-low
    (2, 12.0), // surface-container
    (2, 17.0), // surface-high
    (3, 60.0), // outline
    (3, 30.0), // outline-variant
    (2, 90.0), // inverse-surface
    (2, 20.0), // inverse-on-surface
];

fn srgb_to_lch(r: u8, g: u8, b: u8) -> (f32, f32) {
    let srgb = Srgb::new(r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0);
    let lin: LinSrgb = srgb.into_linear();
    let xyz = Xyz::from_color(lin);
    let lab = Lab::from_color(xyz);
    let lch = Lch::from_color(lab);
    (lch.hue.into_positive_degrees(), lch.chroma)
}

fn tone_rgb(hue: f32, chroma: f32, tone: f32) -> (u8, u8, u8) {
    let lch = Lch::new(tone, chroma, LabHue::from_degrees(hue));
    let lab = Lab::from_color(lch);
    let xyz = Xyz::from_color(lab);
    let lin = LinSrgb::from_color(xyz);
    let srgb: Srgb<f32> = Srgb::from_color(lin);
    let cl = |c: f32| (c.clamp(0.0, 1.0) * 255.0).round() as u8;
    (cl(srgb.red), cl(srgb.green), cl(srgb.blue))
}

/// Generates [light, dark] role colors from primary/secondary seeds.
/// Palette indices: 0 = primary, 1 = secondary, 2 = neutral, 3 = neutral-variant.
fn generate_palettes(
    primary: (u8, u8, u8),
    secondary: (u8, u8, u8),
) -> [[(u8, u8, u8); ROLE_COUNT]; 2] {
    let (ph, pc) = srgb_to_lch(primary.0, primary.1, primary.2);
    let (sh, sc) = srgb_to_lch(secondary.0, secondary.1, secondary.2);
    let p_chroma = pc.min(48.0);
    let pals: [(f32, f32); 4] = [
        (ph, p_chroma),
        (sh, sc.min(32.0)),
        (ph, (p_chroma / 6.0).min(8.0)),
        (ph, (p_chroma / 3.0).min(16.0)),
    ];
    let build = |spec: &[(usize, f32); ROLE_COUNT]| -> [(u8, u8, u8); ROLE_COUNT] {
        std::array::from_fn(|i| {
            let (p, t) = spec[i];
            let (h, c) = pals[p];
            tone_rgb(h, c, t)
        })
    };
    [build(&LIGHT_TONES), build(&DARK_TONES)]
}

fn apply_palettes(theme: &Theme, primary: (u8, u8, u8), secondary: (u8, u8, u8)) {
    let [light, dark] = generate_palettes(primary, secondary);
    let c = |v: (u8, u8, u8)| slint::Color::from_rgb_u8(v.0, v.1, v.2);
    theme.set_primary_light(c(light[0]));
    theme.set_on_primary_light(c(light[1]));
    theme.set_primary_container_light(c(light[2]));
    theme.set_on_primary_container_light(c(light[3]));
    theme.set_secondary_container_light(c(light[4]));
    theme.set_on_secondary_container_light(c(light[5]));
    theme.set_surface_light(c(light[6]));
    theme.set_on_surface_light(c(light[7]));
    theme.set_on_surface_variant_light(c(light[8]));
    theme.set_surface_low_light(c(light[9]));
    theme.set_surface_container_light(c(light[10]));
    theme.set_surface_high_light(c(light[11]));
    theme.set_outline_light(c(light[12]));
    theme.set_outline_variant_light(c(light[13]));
    theme.set_inverse_surface_light(c(light[14]));
    theme.set_inverse_on_surface_light(c(light[15]));
    theme.set_primary_dark(c(dark[0]));
    theme.set_on_primary_dark(c(dark[1]));
    theme.set_primary_container_dark(c(dark[2]));
    theme.set_on_primary_container_dark(c(dark[3]));
    theme.set_secondary_container_dark(c(dark[4]));
    theme.set_on_secondary_container_dark(c(dark[5]));
    theme.set_surface_dark(c(dark[6]));
    theme.set_on_surface_dark(c(dark[7]));
    theme.set_on_surface_variant_dark(c(dark[8]));
    theme.set_surface_low_dark(c(dark[9]));
    theme.set_surface_container_dark(c(dark[10]));
    theme.set_surface_high_dark(c(dark[11]));
    theme.set_outline_dark(c(dark[12]));
    theme.set_outline_variant_dark(c(dark[13]));
    theme.set_inverse_surface_dark(c(dark[14]));
    theme.set_inverse_on_surface_dark(c(dark[15]));
}

// --- Projects store (Library board + Make plan) --------------------------

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Project {
    id: String,
    topic: String,
    angle_kind: String,
    source_title: String,
    title: String,
    hook: String,
    outline: Vec<(String, bool)>,
    description: String,
    hashtags: Vec<String>,
    // Narrated-explainer options (empty in older stores -> defaults below).
    #[serde(default)]
    orientation: String,
    #[serde(default)]
    voice: String,
    #[serde(default)]
    style: String,
    #[serde(default)]
    target: String,
    updated_at: i64,
}

/// Normalized narrated-explainer options: landscape and female voice
/// are the defaults (including for pre-options stores).
fn project_orientation(p: &Project) -> &'static str {
    if p.orientation == "portrait" {
        "portrait"
    } else {
        "landscape"
    }
}

fn project_voice(p: &Project) -> &'static str {
    if p.voice == "male" { "male" } else { "female" }
}

fn project_style(p: &Project) -> &'static str {
    match p.style.as_str() {
        "documentary" => "documentary",
        "graphic" => "graphic",
        _ => "cinematic",
    }
}

fn project_target(p: &Project) -> &'static str {
    if p.target == "explainer" {
        "explainer"
    } else {
        "teaser"
    }
}

/// Stable per-plan seed so every frame of one video is generated with
/// the same seed (helps subject consistency on seed-aware providers).
fn plan_seed(plan_id: &str) -> u32 {
    let mut hash: u32 = 0x811c9dc5;
    for b in plan_id.bytes() {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}

static STORE_PATH: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

#[cfg(target_os = "android")]
fn init_store_path(path: std::path::PathBuf) {
    let _ = STORE_PATH.set(path);
}

fn store_path() -> std::path::PathBuf {
    if let Some(p) = STORE_PATH.get() {
        return p.clone();
    }
    let base = dirs::data_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    base.join("ideabox").join("ideabox-projects.json")
}

fn load_projects() -> Vec<Project> {
    let Ok(text) = std::fs::read_to_string(store_path()) else {
        return Vec::new();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

fn save_projects(projects: &[Project]) {
    let path = store_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(projects) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Civil date (y, m, d) from days since the Unix epoch (Hinnant inverse).
fn civil_from_days(z_in: i64) -> (i64, i64, i64) {
    let z = z_in + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn format_updated(ts_millis: i64) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let then_days = ts_millis.div_euclid(86_400_000);
    let now_days = now_millis().div_euclid(86_400_000);
    let diff = now_days - then_days;
    if diff <= 0 {
        "Today".into()
    } else if diff == 1 {
        "Yesterday".into()
    } else if diff < 30 {
        format!("{diff}d ago")
    } else {
        let (_y, m, d) = civil_from_days(then_days);
        format!("{d} {}", MONTHS[(m - 1).clamp(0, 11) as usize])
    }
}

fn mutate_current(
    projects: &Arc<std::sync::Mutex<Vec<Project>>>,
    current: &Arc<std::sync::Mutex<Option<String>>>,
    f: impl FnOnce(&mut Project),
) {
    let id = current.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let Some(id) = id else { return };
    let mut guard = projects.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(p) = guard.iter_mut().find(|p| p.id == id) {
        f(p);
        p.updated_at = now_millis();
        save_projects(&guard);
    }
}

fn push_board(ui: &AppWindow, projects: &[Project]) {
    let mut sorted: Vec<Project> = projects.to_vec();
    sorted.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let selected = library_selection()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    let rows: Vec<ProjectRow> = sorted
        .iter()
        .map(|p| ProjectRow {
            id: p.id.clone().into(),
            topic: p.topic.clone().into(),
            title: p.title.clone().into(),
            kind: kind_label(&p.angle_kind).into(),
            updated: format_updated(p.updated_at).into(),
            selected: selected.iter().any(|id| id == &p.id),
        })
        .collect();
    ui.set_board_empty(sorted.is_empty());
    ui.set_library_selected_count(selected.len() as i32);
    ui.set_history(ModelRc::new(VecModel::from(
        rows.iter().take(5).cloned().collect::<Vec<_>>(),
    )));
    ui.set_suggestions(ModelRc::new(VecModel::from(build_suggestions(&sorted))));
    ui.set_board(ModelRc::new(VecModel::from(rows)));
}

/// Ids of Library ideas selected in edit mode (shared with the UI rows).
fn library_selection() -> &'static std::sync::Mutex<Vec<String>> {
    static SELECTION: std::sync::OnceLock<std::sync::Mutex<Vec<String>>> =
        std::sync::OnceLock::new();
    SELECTION.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

/// First-pass taste ranking for the home "Try a topic" carousel: topics you
/// made recently score highest, repeats add weight, and static starters fill
/// in until there is enough history. Each entry keeps a short prompt.
fn build_suggestions(projects: &[Project]) -> Vec<SuggestionRow> {
    let mut scored: Vec<(String, String, f64)> = Vec::new();
    for (rank, p) in projects.iter().enumerate() {
        let topic = p.topic.trim();
        if topic.is_empty() {
            continue;
        }
        let weight = 1.0 / (1.0 + rank as f64);
        if let Some(entry) = scored
            .iter_mut()
            .find(|(t, _, _)| t.eq_ignore_ascii_case(topic))
        {
            entry.2 += weight;
        } else {
            scored.push((topic.to_string(), p.title.trim().to_string(), weight));
        }
    }
    scored.sort_by(|a, b| b.2.total_cmp(&a.2));
    let mut out: Vec<SuggestionRow> = scored
        .into_iter()
        .take(6)
        .map(|(topic, title, _)| {
            let prompt = if title.is_empty() || title.eq_ignore_ascii_case(&topic) {
                "From your recent ideas".to_string()
            } else {
                title
            };
            SuggestionRow {
                topic: topic.into(),
                prompt: truncate_chars(&prompt, 90).into(),
            }
        })
        .collect();
    for (topic, prompt) in [
        ("Yellow by Coldplay", "A song with a story behind it"),
        ("Interstellar", "A film full of big questions"),
        ("cast iron cooking", "Bring a skillet back to life"),
    ] {
        if out.len() >= 4 {
            break;
        }
        if !out
            .iter()
            .any(|s| s.topic.as_str().eq_ignore_ascii_case(topic))
        {
            out.push(SuggestionRow {
                topic: topic.into(),
                prompt: prompt.into(),
            });
        }
    }
    out
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn apply_outline(ui: &AppWindow, project: &Project) {
    let rows: Vec<OutlineRow> = project
        .outline
        .iter()
        .map(|(t, done)| OutlineRow {
            title: t.clone().into(),
            done: *done,
        })
        .collect();
    ui.set_outline_all_done(
        !project.outline.is_empty() && project.outline.iter().all(|(_, done)| *done),
    );
    ui.set_plan_outline(ModelRc::new(VecModel::from(rows)));
}

fn apply_plan(ui: &AppWindow, project: &Project, storyboard: &Storyboard) {
    ui.set_narration_busy(false);
    ui.set_narration_status("".into());
    ui.set_video_busy(false);
    // Open/share is Android-only (system intents); on other targets
    // there is never a compiled video to offer.
    #[cfg(target_os = "android")]
    let compiled_ready = std::fs::metadata(media_dir(&project.id).join("video.mp4"))
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    #[cfg(not(target_os = "android"))]
    let compiled_ready = false;
    ui.set_video_ready(compiled_ready);
    ui.set_video_status(if compiled_ready {
        "Video ready".into()
    } else {
        "".into()
    });
    ui.set_img_orientation(if project_orientation(project) == "portrait" {
        1
    } else {
        0
    });
    ui.set_tts_voice(if project_voice(project) == "male" {
        1
    } else {
        0
    });
    ui.set_style_index(match project_style(project) {
        "documentary" => 1,
        "graphic" => 2,
        _ => 0,
    });
    ui.set_format_index(if project_target(project) == "explainer" {
        1
    } else {
        0
    });
    ui.set_plan_id(project.id.clone().into());
    ui.set_plan_topic(project.topic.clone().into());
    ui.set_plan_kind(kind_label(&project.angle_kind).into());
    ui.set_plan_title(project.title.clone().into());
    ui.set_plan_hook(project.hook.clone().into());
    ui.set_plan_desc(project.description.clone().into());
    ui.set_plan_tags(project.hashtags.join(" ").into());
    apply_outline(ui, project);
    // Restore the storyboard from scenes.json (if this plan made one).
    let restored: Vec<SceneState> =
        std::fs::read_to_string(media_dir(&project.id).join("scenes.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
    let mut restored = restored;
    for scene in &mut restored {
        for shot in &mut scene.shots {
            if !shot.file.is_empty() {
                shot.thumb = load_thumb(&media_dir(&project.id).join(&shot.file));
            }
        }
    }
    {
        let mut guard = storyboard.lock().unwrap_or_else(|p| p.into_inner());
        *guard = restored.clone();
    }
    push_storyboard(ui, &restored, &project.id);
    ui.set_plan_loading(false);
}

// --- Plan generation (/plan + template fallback) --------------------------

#[derive(Default, serde::Deserialize)]
struct RemotePlan {
    #[serde(default)]
    hook: String,
    #[serde(default)]
    outline: Vec<String>,
    #[serde(default)]
    description: String,
    #[serde(default)]
    hashtags: Vec<String>,
}

fn template_plan(
    topic: &str,
    title: &str,
    angle_kind: &str,
) -> (String, Vec<String>, String, Vec<String>) {
    let angle_name = if angle_kind.trim().is_empty() {
        "video idea"
    } else {
        angle_kind.trim()
    };
    let hook = format!(
        "What if the detail you have overlooked in {topic} is the one that changes how you see it? Let's follow that thread and find out."
    );
    let beats: [&str; 3] = [
        "One story to open: the stakes of the topic",
        "The detail everyone gets wrong",
        "The receipts: moments that prove it",
    ];
    let outline = vec![
        "Cold open: pose the hook question".to_string(),
        format!("Set the scene: what {topic} is"),
        beats[0].to_string(),
        beats[1].to_string(),
        beats[2].to_string(),
        "Payoff + call to action".to_string(),
    ];
    let description = format!(
        "{title} — a video about {topic}, told through the angle: {angle_name}. We follow the details that make the subject worth exploring and give viewers a clear reason to keep watching."
    );
    let topic_tag: String = topic.chars().filter(|c| c.is_alphanumeric()).collect();
    let mut hashtags = vec![
        format!("#{topic_tag}"),
        "#VideoIdeas".to_string(),
        "#YouTubeIdeas".to_string(),
    ];
    hashtags.dedup();
    (hook, outline, description, hashtags)
}

/// Returns (hook, outline, description, hashtags, notice).
fn fetch_plan(
    topic: &str,
    title: &str,
    angle_kind: &str,
    source_title: &str,
) -> (String, Vec<String>, String, Vec<String>, Option<String>) {
    let template = || {
        let (h, o, d, t) = template_plan(topic, title, angle_kind);
        (h, o, d, t, None)
    };
    let Some(base) = option_env!("IDEABOX_BACKEND_URL") else {
        return template();
    };
    let body = serde_json::json!({
        "topic": topic.trim(),
        "type": "topic",
        "angle": angle_kind,
        "mood": "natural",
        "title": title,
        "angleKind": angle_kind,
        "sourceTitle": source_title,
    });
    let fallback = |msg: String| {
        let (h, o, d, t) = template_plan(topic, title, angle_kind);
        (h, o, d, t, Some(msg))
    };
    let resp = match ureq::post(&format!("{base}/plan"))
        .timeout(std::time::Duration::from_secs(20))
        .send_json(body)
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("ideabox plan request failed: {e:?}");
            return fallback(match &e {
                ureq::Error::Status(..) => "Generator hiccup — showing offline plan".into(),
                _ => "No connection — showing offline plan".into(),
            });
        }
    };
    let remote: RemotePlan = match resp.into_json() {
        Ok(v) => v,
        Err(_) => return fallback("Generator hiccup — showing offline plan".into()),
    };
    if remote.hook.trim().is_empty()
        || remote.outline.len() < 3
        || remote.description.trim().is_empty()
    {
        return fallback("Generator hiccup — showing offline plan".into());
    }
    (
        remote.hook,
        remote.outline,
        remote.description,
        remote.hashtags,
        None,
    )
}

// --- Narrated explainer: shot script (/scenes) + media (/tts, /image) ------

#[derive(Clone, Default, serde::Deserialize)]
struct RemoteShot {
    #[serde(default)]
    prompt: String,
    #[serde(default, rename = "shotType")]
    shot_type: String,
    #[serde(default)]
    motion: String,
    #[serde(default, rename = "searchQuery")]
    search_query: String,
}

#[derive(Clone, Default, serde::Deserialize)]
struct RemoteScene {
    #[serde(default)]
    narration: String,
    #[serde(default)]
    shots: Vec<RemoteShot>,
}

#[derive(Default, serde::Deserialize)]
struct RemoteScenes {
    #[serde(default)]
    scenes: Vec<RemoteScene>,
}

/// One shot in the persisted storyboard. `scenes.json` in the plan's media
/// directory is this list serialized: the composer reads narration and
/// motion from it, and the app restores the storyboard from it.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
struct ShotState {
    #[serde(default)]
    id: u32,
    #[serde(default)]
    prompt: String,
    #[serde(default, rename = "type")]
    shot_type: String,
    #[serde(default)]
    motion: String,
    #[serde(default)]
    file: String,
    #[serde(default)]
    query: String,
    /// Decoded thumbnail pixels, kept only in memory for the UI.
    #[serde(skip)]
    thumb: Option<(u32, u32, Vec<u8>)>,
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
struct SceneState {
    #[serde(default)]
    narration: String,
    #[serde(default)]
    shots: Vec<ShotState>,
}

/// Storyboard shared with the UI callbacks (persisted per plan).
type Storyboard = std::sync::Arc<std::sync::Mutex<Vec<SceneState>>>;

fn rgba_image(rgba: &(u32, u32, Vec<u8>)) -> slint::Image {
    let (w, h, raw) = rgba;
    let mut buf = slint::SharedPixelBuffer::<slint::Rgba8Pixel>::new(*w, *h);
    buf.make_mut_bytes().copy_from_slice(raw);
    slint::Image::from_rgba8(buf)
}

/// Decodes an image file and shrinks it to a storyboard thumbnail so many
/// shots can live in the UI without holding full frames in memory.
fn load_thumb(path: &std::path::Path) -> Option<(u32, u32, Vec<u8>)> {
    let bytes = std::fs::read(path).ok()?;
    let img = image::load_from_memory(&bytes).ok()?;
    let width: u32 = 320;
    let height = (img.height() * width / img.width().max(1)).max(1);
    let thumb = image::imageops::thumbnail(&img, width, height);
    Some((thumb.width(), thumb.height(), thumb.into_raw()))
}

fn push_storyboard(ui: &AppWindow, scenes: &[SceneState], plan_id: &str) {
    let dir = media_dir(plan_id);
    let rows: Vec<SceneRow> = scenes
        .iter()
        .enumerate()
        .map(|(i, sc)| {
            let shots: Vec<ShotRow> = sc
                .shots
                .iter()
                .map(|sh| ShotRow {
                    thumb: sh.thumb.as_ref().map(rgba_image).unwrap_or_default(),
                    has_image: sh.thumb.is_some(),
                    label: format!("{} · {}", sh.shot_type, sh.motion).into(),
                })
                .collect();
            SceneRow {
                narration: sc.narration.clone().into(),
                has_audio: dir.join(format!("scene-{i}.mp3")).exists(),
                shots: ModelRc::new(VecModel::from(shots)),
            }
        })
        .collect();
    ui.set_scenes(ModelRc::new(VecModel::from(rows)));
}

fn write_scenes_json(plan_id: &str, scenes: &[SceneState]) {
    let dir = media_dir(plan_id);
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(text) = serde_json::to_string_pretty(scenes) {
        let _ = std::fs::write(dir.join("scenes.json"), text);
    }
}

fn write_pack(plan_id: &str, project: &Project) {
    let dir = media_dir(plan_id);
    let _ = std::fs::create_dir_all(&dir);
    let text = format!(
        "{}\n\n{}\n\n{}",
        project.title,
        project.description,
        project.hashtags.join(" ")
    );
    let _ = std::fs::write(dir.join("ideapack.txt"), text);
}

fn shot_file(scene: usize, id: u32, bytes: &[u8]) -> String {
    // Providers return JPEG or PNG; name the file by magic bytes so the
    // composer and the app can decode it later.
    let ext = if bytes.starts_with(&[0xff, 0xd8]) {
        "jpg"
    } else {
        "png"
    };
    format!("scene-{scene}-shot-{id}.{ext}")
}

fn remove_shot_files(plan_id: &str, scene: usize, id: u32) {
    let dir = media_dir(plan_id);
    let prefix = format!("scene-{scene}-shot-{id}.");
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// Asks the Worker for a shot list from the current plan. Ticked outline
/// beats win; with none ticked, all beats are used.
fn fetch_scenes(project: &Project) -> Result<Vec<RemoteScene>, String> {
    let Some(base) = option_env!("IDEABOX_BACKEND_URL") else {
        return Err("No connection — showing offline plan".into());
    };
    let ticked: Vec<String> = project
        .outline
        .iter()
        .filter(|(_, done)| *done)
        .map(|(t, _)| t.clone())
        .collect();
    let outline: Vec<String> = if ticked.is_empty() {
        project.outline.iter().map(|(t, _)| t.clone()).collect()
    } else {
        ticked
    };
    let body = serde_json::json!({
        "topic": project.topic,
        "title": project.title,
        "hook": project.hook,
        "outline": outline,
        "orientation": project_orientation(project),
        "style": project_style(project),
        "target": project_target(project),
    });
    let resp = match ureq::post(&format!("{base}/scenes"))
        .timeout(std::time::Duration::from_secs(45))
        .send_json(body)
    {
        Ok(resp) => resp,
        Err(ureq::Error::Status(_, response)) => {
            // Surface why, not just that it failed: the Worker's error
            // code (rate_limited, upstream, …) picks the message.
            let code = response
                .into_json::<serde_json::Value>()
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
                .unwrap_or_default();
            return Err(match code.as_str() {
                "rate_limited" => {
                    "Too many tries in a minute — wait a moment and try again".to_string()
                }
                "upstream" => {
                    "The AI model is busy or out of quota — try again shortly".to_string()
                }
                _ => "Generator hiccup — could not write shots".to_string(),
            });
        }
        Err(_) => return Err("No connection — could not write shots".to_string()),
    };
    let remote: RemoteScenes = resp
        .into_json()
        .map_err(|_| "Generator hiccup — could not write shots".to_string())?;
    if remote
        .scenes
        .iter()
        .all(|sc| sc.narration.trim().is_empty() || sc.shots.is_empty())
    {
        return Err("Generator hiccup — could not write shots".into());
    }
    Ok(remote
        .scenes
        .into_iter()
        .filter(|sc| !sc.narration.trim().is_empty() && !sc.shots.is_empty())
        .collect())
}

/// One media call (/tts or /image). Ok(bytes) on success; Err carries the
/// HTTP status (503 = server media key not set yet), 0 for network errors.
fn fetch_media(path: &str, body: serde_json::Value, timeout_secs: u64) -> Result<Vec<u8>, u16> {
    use std::io::Read as _;
    let Some(base) = option_env!("IDEABOX_BACKEND_URL") else {
        return Err(0);
    };
    let resp = match ureq::post(&format!("{base}{path}"))
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .send_json(body)
    {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) => return Err(code),
        Err(_) => return Err(0),
    };
    let mut bytes = Vec::new();
    resp.into_reader()
        .read_to_end(&mut bytes)
        .map_err(|_| 0u16)?;
    Ok(bytes)
}

/// One text call (the /svg illustration endpoint). Err carries HTTP status.
fn fetch_text(path: &str, body: serde_json::Value, timeout_secs: u64) -> Result<String, u16> {
    use std::io::Read as _;
    let Some(base) = option_env!("IDEABOX_BACKEND_URL") else {
        return Err(0);
    };
    let resp = match ureq::post(&format!("{base}{path}"))
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .send_json(body)
    {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) => return Err(code),
        Err(_) => return Err(0),
    };
    let mut bytes = Vec::new();
    resp.into_reader()
        .read_to_end(&mut bytes)
        .map_err(|_| 0u16)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Rasterizes an SVG document to PNG bytes at the frame size (resvg,
/// pure Rust). The script model writes these; this is what makes
/// generation quota-free (tokens, not Neurons).
pub fn rasterize_svg(svg: &str, _width: u32, _height: u32) -> Option<Vec<u8>> {
    // resvg 0.38: parse from bytes, render at the tree's own size (the
    // Worker pins width/height to the frame size). Text is intentionally
    // not converted to paths — generated SVGs must not contain text.
    use resvg::usvg::TreeParsing as _;
    use resvg::usvg::TreePostProc as _;
    let mut tree =
        resvg::usvg::Tree::from_data(svg.as_bytes(), &resvg::usvg::Options::default()).ok()?;
    // resvg 0.38 only bakes absolute transforms during postprocess; without
    // it every path renders at a zero transform (blank image).
    let mut fontdb = resvg::usvg::fontdb::Database::new();
    fontdb.load_system_fonts();
    tree.postprocess(
        resvg::usvg::PostProcessingSteps {
            convert_text_into_paths: true,
        },
        &fontdb,
    );
    let size = tree.size.to_int_size();
    let mut pixmap = resvg::tiny_skia::Pixmap::new(size.width(), size.height())?;
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::default(),
        &mut pixmap.as_mut(),
    );
    let img = image::RgbaImage::from_raw(size.width(), size.height(), pixmap.data().to_vec())?;
    let mut out = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .ok()?;
    Some(out)
}

/// One shot image, with fallbacks in order: generated raster (Workers AI /
/// Pollinations inside the Worker) -> SVG illustration coded by the script
/// model and rasterized here -> a real Commons photo by keyword. Returns
/// the bytes plus whether the AI quota was seen exhausted on the way.
fn fetch_shot_image_bytes(
    prompt: &str,
    query: &str,
    style: &str,
    size: &str,
    orientation: &str,
    seed: u32,
    skip_generation: bool,
) -> (Option<Vec<u8>>, bool) {
    let mut quota_seen = false;
    if !skip_generation {
        match fetch_media(
            "/image",
            serde_json::json!({
                "prompt": prompt,
                "style": style,
                "seed": seed,
                "size": size,
            }),
            120,
        ) {
            Ok(bytes) => return (Some(bytes), false),
            Err(503) => quota_seen = true,
            Err(_) => {}
        }
    }
    if let Ok(svg) = fetch_text(
        "/svg",
        serde_json::json!({
            "prompt": prompt,
            "style": style,
            "orientation": orientation,
        }),
        90,
    ) {
        let (w, h) = if orientation == "portrait" {
            (720, 1280)
        } else {
            (1280, 720)
        };
        if let Some(png) = rasterize_svg(&svg, w, h) {
            return (Some(png), quota_seen);
        }
    }
    match fetch_media(
        "/image",
        serde_json::json!({
            "prompt": prompt,
            "query": query,
            "source": "photo",
            "size": size,
        }),
        120,
    ) {
        Ok(bytes) => (Some(bytes), quota_seen),
        Err(503) => (None, true),
        Err(_) => (None, quota_seen),
    }
}

fn media_dir(plan_id: &str) -> std::path::PathBuf {
    let base = store_path();
    let parent = base
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    parent.join("media").join(plan_id)
}

fn save_media(plan_id: &str, name: &str, bytes: &[u8]) {
    let dir = media_dir(plan_id);
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join(name), bytes);
}

fn decode_rgba(bytes: &[u8], portrait: bool) -> Option<(u32, u32, Vec<u8>)> {
    let img = image::load_from_memory(bytes).ok()?.to_rgba8();
    // Center-crop to the chosen aspect (16:9 landscape / 9:16 portrait)
    // instead of distorting; providers return square frames or photos in
    // arbitrary aspects.
    let (tw, th): (u32, u32) = if portrait { (9, 16) } else { (16, 9) };
    let (w, h) = (img.width(), img.height());
    let cropped = if w.saturating_mul(th) > h.saturating_mul(tw) && h > 0 {
        let cw = h * tw / th;
        image::imageops::crop_imm(&img, (w - cw) / 2, 0, cw, h).to_image()
    } else if h.saturating_mul(tw) > w.saturating_mul(th) && w > 0 {
        let ch = w * th / tw;
        image::imageops::crop_imm(&img, 0, (h - ch) / 2, w, ch).to_image()
    } else {
        img
    };
    Some((cropped.width(), cropped.height(), cropped.into_raw()))
}

/// Fetches the wallpaper's Monet seed colors (primary, secondary, tertiary)
/// via `WallpaperManager.getWallpaperColors`, as packed 0xRRGGBB ints.
/// Any JNI failure yields `None` and the static palette is used.
#[cfg(target_os = "android")]
#[cfg(target_os = "android")]
fn android_files_dir(app: &slint::android::AndroidApp) -> Option<std::path::PathBuf> {
    let vm = unsafe { jni::JavaVM::from_raw(app.vm_as_ptr().cast()).ok()? };
    let mut guard = vm.attach_current_thread().ok()?;
    let env: &mut jni::JNIEnv = &mut guard;
    let _ = env.exception_clear();
    let result = (|| -> Option<std::path::PathBuf> {
        let activity_thread = env.find_class("android/app/ActivityThread").ok()?;
        let context = env
            .call_static_method(
                &activity_thread,
                "currentApplication",
                "()Landroid/app/Application;",
                &[],
            )
            .ok()?
            .l()
            .ok()?;
        let file = env
            .call_method(&context, "getFilesDir", "()Ljava/io/File;", &[])
            .ok()?
            .l()
            .ok()?;
        let path_obj = env
            .call_method(&file, "getPath", "()Ljava/lang/String;", &[])
            .ok()?
            .l()
            .ok()?;
        let jstr = jni::objects::JString::from(path_obj);
        let s = env.get_string(&jstr).ok()?.to_string_lossy().into_owned();
        if s.is_empty() {
            None
        } else {
            Some(std::path::PathBuf::from(s))
        }
    })();
    if result.is_none() {
        let _ = env.exception_clear();
    }
    result
}

#[cfg(target_os = "android")]
fn monet_seeds(app: &slint::android::AndroidApp) -> Option<(i32, i32, i32)> {
    // SAFETY: vm_as_ptr is the process JavaVM provided by android-activity;
    // it outlives this call. from_raw merely wraps the pointer.
    let vm = unsafe { jni::JavaVM::from_raw(app.vm_as_ptr().cast()).ok()? };
    let mut guard = vm.attach_current_thread().ok()?;
    let env: &mut jni::JNIEnv = &mut guard;
    let _ = env.exception_clear();
    // Application context via ActivityThread (no activity jobject needed).
    let activity_thread = env.find_class("android/app/ActivityThread").ok()?;
    let context = env
        .call_static_method(
            &activity_thread,
            "currentApplication",
            "()Landroid/app/Application;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    let context_class = env.find_class("android/content/Context").ok()?;
    let wallpaper_obj = env
        .get_static_field(&context_class, "WALLPAPER_SERVICE", "Ljava/lang/String;")
        .ok()?
        .l()
        .ok()?;
    let _ = wallpaper_obj;
    let resources = env
        .call_method(
            &context,
            "getResources",
            "()Landroid/content/res/Resources;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    // Packed ARGB ints straight from the system Monet color resources
    // (accent ramps are generated from the wallpaper by the framework).
    // Avoids WallpaperColors/Color instance methods entirely.
    let seed = |env: &mut jni::JNIEnv, name: &str| -> Option<i32> {
        let result = (|| -> Option<i32> {
            let jname = env.new_string(name).ok()?;
            let jtype = env.new_string("color").ok()?;
            let jpkg = env.new_string("android").ok()?;
            let id = env
                .call_method(
                    &resources,
                    "getIdentifier",
                    "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I",
                    &[
                        jni::objects::JValue::Object(&jname),
                        jni::objects::JValue::Object(&jtype),
                        jni::objects::JValue::Object(&jpkg),
                    ],
                )
                .ok()?
                .i()
                .ok()?;
            if id == 0 {
                return None;
            }
            let v = env
                .call_method(
                    &resources,
                    "getColor",
                    "(I)I",
                    &[jni::objects::JValue::Int(id)],
                )
                .ok()?
                .i()
                .ok()?;
            Some(v & 0xFFFFFF)
        })();
        if result.is_none() {
            // Never leak a pending Java exception to the next JNI caller.
            let _ = env.exception_clear();
        }
        result
    };
    let primary = seed(env, "system_accent1_500")?;
    let secondary = seed(env, "system_accent2_500").unwrap_or(primary);
    let tertiary = seed(env, "system_accent3_500").unwrap_or(secondary);
    Some((primary, secondary, tertiary))
}

/// Reads the Android status bar height in density-independent pixels via
/// the `status_bar_height` system dimen. `None` on any JNI failure.
#[cfg(target_os = "android")]
fn status_bar_dp(app: &slint::android::AndroidApp) -> Option<f32> {
    // SAFETY: same JavaVM validity argument as monet_seeds.
    let vm = unsafe { jni::JavaVM::from_raw(app.vm_as_ptr().cast()).ok()? };
    let mut guard = vm.attach_current_thread().ok()?;
    let env: &mut jni::JNIEnv = &mut guard;
    let _ = env.exception_clear();
    let activity_thread = env.find_class("android/app/ActivityThread").ok()?;
    let context = env
        .call_static_method(
            &activity_thread,
            "currentApplication",
            "()Landroid/app/Application;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    let resources = env
        .call_method(
            &context,
            "getResources",
            "()Landroid/content/res/Resources;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    let name = env.new_string("status_bar_height").ok()?;
    let def_type = env.new_string("dimen").ok()?;
    let def_pkg = env.new_string("android").ok()?;
    let id = env
        .call_method(
            &resources,
            "getIdentifier",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I",
            &[
                jni::objects::JValue::Object(&name),
                jni::objects::JValue::Object(&def_type),
                jni::objects::JValue::Object(&def_pkg),
            ],
        )
        .ok()?
        .i()
        .ok()?;
    if id == 0 {
        return None;
    }
    let px = env
        .call_method(
            &resources,
            "getDimensionPixelSize",
            "(I)I",
            &[jni::objects::JValue::Int(id)],
        )
        .ok()?
        .i()
        .ok()?;
    let metrics = env
        .call_method(
            &resources,
            "getDisplayMetrics",
            "()Landroid/util/DisplayMetrics;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    let density = env.get_field(&metrics, "density", "F").ok()?.f().ok()?;
    if density <= 0.0 {
        return None;
    }
    Some(px as f32 / density)
}

/// Process JavaVM pointer, captured at startup so later clipboard calls can
/// attach to Java threads.
#[cfg(target_os = "android")]
static ANDROID_VM: std::sync::OnceLock<usize> = std::sync::OnceLock::new();

#[cfg(target_os = "android")]
fn init_clipboard(vm: *mut std::ffi::c_void) {
    let _ = ANDROID_VM.set(vm as usize);
}

// --- On-device video composition (Java VideoComposer via JNI) --------------
//
// android.media MediaCodec/MediaMuxer do the encoding/muxing (the hardware
// equivalent of ffmpeg's encode stage — Workers cannot run ffmpeg binaries
// at all, and the assets already live on the phone). The Java side is in
// java/com/ideabox/VideoComposer.java, compiled into the APK by cargo-apk2.

#[cfg(target_os = "android")]
fn load_composer_class<'local>(
    env: &mut jni::JNIEnv<'local>,
) -> Option<(jni::objects::JClass<'local>, jni::objects::JObject<'local>)> {
    let activity_thread = env.find_class("android/app/ActivityThread").ok()?;
    let context = env
        .call_static_method(
            &activity_thread,
            "currentApplication",
            "()Landroid/app/Application;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    let loader = env
        .call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .ok()?
        .l()
        .ok()?;
    let name = env.new_string("com.ideabox.VideoComposer").ok()?;
    let class_obj = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[jni::objects::JValue::Object(&name)],
        )
        .ok()?
        .l()
        .ok()?;
    let class = jni::objects::JClass::from(class_obj);
    Some((class, context))
}

/// (percent, label) published by the Java composer; polled for the UI.
#[cfg(target_os = "android")]
fn composer_progress() -> Option<(i32, String)> {
    let vm_ptr = *ANDROID_VM.get()? as *mut std::ffi::c_void;
    let vm = unsafe { jni::JavaVM::from_raw(vm_ptr.cast()).ok()? };
    let mut guard = vm.attach_current_thread().ok()?;
    let env: &mut jni::JNIEnv = &mut guard;
    let _ = env.exception_clear();
    let (class, _) = load_composer_class(env)?;
    let pct = env
        .get_static_field(&class, "progressPercent", "I")
        .ok()?
        .i()
        .ok()?;
    let label_obj = env
        .get_static_field(&class, "progressLabel", "Ljava/lang/String;")
        .ok()?
        .l()
        .ok()?;
    let jstring = unsafe { jni::objects::JString::from_raw(label_obj.as_raw()) };
    let label = env.get_string(&jstring).ok()?.to_str().ok()?.to_string();
    Some((pct, label))
}

#[cfg(not(target_os = "android"))]
fn composer_progress() -> Option<(i32, String)> {
    None
}

/// Runs the Java composer on the calling thread; returns where the finished
/// video was saved (e.g. "Movies/IdeaBox/ideabox-….mp4").
#[cfg(target_os = "android")]
fn android_compose_video(
    media_dir: &std::path::Path,
    output: &std::path::Path,
    orientation: &str,
    title: &str,
    hook: &str,
) -> Result<String, String> {
    let Some(&stored) = ANDROID_VM.get() else {
        return Err("Android runtime not ready".into());
    };
    let vm_ptr = stored as *mut std::ffi::c_void;
    let vm = unsafe { jni::JavaVM::from_raw(vm_ptr.cast()).map_err(|e| e.to_string())? };
    let mut guard = vm
        .attach_current_thread()
        .map_err(|e| format!("attach failed: {e}"))?;
    let env: &mut jni::JNIEnv = &mut guard;
    let _ = env.exception_clear();
    let run = (|| -> Result<String, String> {
        let (class, context) = load_composer_class(env).ok_or("composer class not found")?;
        let dir_s = env
            .new_string(media_dir.to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let out_s = env
            .new_string(output.to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let orient_s = env.new_string(orientation).map_err(|e| e.to_string())?;
        let title_s = env.new_string(title).map_err(|e| e.to_string())?;
        let hook_s = env.new_string(hook).map_err(|e| e.to_string())?;
        let value = env
            .call_static_method(
                &class,
                "composeSafe",
                "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[
                    jni::objects::JValue::Object(&context),
                    jni::objects::JValue::Object(&dir_s),
                    jni::objects::JValue::Object(&out_s),
                    jni::objects::JValue::Object(&orient_s),
                    jni::objects::JValue::Object(&title_s),
                    jni::objects::JValue::Object(&hook_s),
                ],
            )
            .map_err(|e| {
                let _ = env.exception_clear();
                format!("composer call failed: {e:?}")
            })?;
        let obj = value.l().map_err(|e| e.to_string())?;
        let jstring = unsafe { jni::objects::JString::from_raw(obj.as_raw()) };
        let java_str = env.get_string(&jstring).map_err(|e| e.to_string())?;
        let text = java_str
            .to_str()
            .map(|s| s.to_string())
            .map_err(|_| "bad composer result".to_string())?;
        match text.strip_prefix("ERROR: ") {
            Some(msg) => Err(msg.to_string()),
            None => Ok(text),
        }
    })();
    if run.is_err() {
        let _ = env.exception_clear();
    }
    run
}

/// Finds an ffmpeg binary, in order: $IDEABOX_FFMPEG, next to the
/// executable (bundled builds ship it there), inside an AppImage
/// ($APPDIR), then the first `ffmpeg` on PATH.
fn find_ffmpeg() -> Option<std::path::PathBuf> {
    if let Ok(explicit) = std::env::var("IDEABOX_FFMPEG") {
        let path = std::path::PathBuf::from(&explicit);
        if path.is_file() {
            return Some(path);
        }
    }
    let exe_name = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(exe_name));
            candidates.push(dir.join("lib").join("ideabox").join(exe_name));
        }
    }
    if let Ok(appdir) = std::env::var("APPDIR") {
        let root = std::path::PathBuf::from(appdir);
        candidates.push(root.join(exe_name));
        candidates.push(root.join("usr").join("bin").join(exe_name));
    }
    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|dir| dir.join(exe_name))
        .find(|candidate| candidate.is_file())
}

fn probe_duration_secs(ffmpeg: &std::path::Path, file: &std::path::Path) -> f64 {
    let output = std::process::Command::new(ffmpeg)
        .args(["-i"])
        .arg(file)
        .output();
    let Ok(output) = output else {
        return 3.0;
    };
    let stderr = String::from_utf8_lossy(&output.stderr);
    for line in stderr.lines() {
        if let Some(rest) = line.split("Duration: ").nth(1) {
            let hms: Vec<&str> = rest.split(',').next().unwrap_or("").split(':').collect();
            if hms.len() == 3 {
                let secs: f64 = hms[0].trim().parse().unwrap_or(0.0) * 3600.0
                    + hms[1].trim().parse::<f64>().unwrap_or(0.0) * 60.0
                    + hms[2].trim().parse().unwrap_or(0.0);
                if secs > 0.0 {
                    return secs;
                }
            }
        }
    }
    3.0
}

/// Desktop video composition via an ffmpeg subprocess (the Android build
/// uses MediaCodec instead). Frames are generated here in Rust (same eased
/// shot motion as the Java composer) and piped as raw RGB to ffmpeg, which
/// encodes H.264 and concatenates the scene narrations as AAC with a
/// loudnorm pass. Burned captions/end card remain Android-only for now.
pub fn desktop_compose_video(
    media_dir: &std::path::Path,
    output: &std::path::Path,
    orientation: &str,
    _title: &str,
    _hook: &str,
) -> Result<String, String> {
    use std::io::Write as _;
    let Some(ffmpeg) = find_ffmpeg() else {
        return Err(
            "ffmpeg not found — install ffmpeg (or set IDEABOX_FFMPEG) to compile video on desktop"
                .into(),
        );
    };
    let (width, height): (u32, u32) = if orientation == "landscape" {
        (1280, 720)
    } else {
        (720, 1280)
    };
    // Discover scenes: scenes.json (shot pipeline) or legacy single images.
    struct DeskScene {
        audio: std::path::PathBuf,
        shots: Vec<(std::path::PathBuf, String)>,
        duration: f64,
    }
    let mut scenes: Vec<DeskScene> = Vec::new();
    let meta: Vec<SceneState> = std::fs::read_to_string(media_dir.join("scenes.json"))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    for (i, state) in meta.iter().enumerate() {
        let audio = media_dir.join(format!("scene-{i}.mp3"));
        let mut shots: Vec<(std::path::PathBuf, String)> = Vec::new();
        for shot in &state.shots {
            if shot.file.is_empty() {
                continue;
            }
            let path = media_dir.join(&shot.file);
            if path.exists() {
                shots.push((path, shot.motion.clone()));
            }
        }
        if shots.is_empty() {
            for ext in ["jpg", "png"] {
                let candidate = media_dir.join(format!("scene-{i}.{ext}"));
                if candidate.exists() {
                    shots.push((candidate, "zoom-in".into()));
                    break;
                }
            }
        }
        if audio.exists() && !shots.is_empty() {
            let duration = probe_duration_secs(&ffmpeg, &audio);
            scenes.push(DeskScene {
                audio,
                shots,
                duration,
            });
        }
    }
    if scenes.is_empty() {
        return Err("no scenes found — create the narrated explainer first".into());
    }
    let mut args: Vec<String> = vec![
        "-y".into(),
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "rgb24".into(),
        "-s".into(),
        format!("{width}x{height}"),
        "-r".into(),
        "24".into(),
        "-i".into(),
        "-".into(),
    ];
    for scene in &scenes {
        args.push("-i".into());
        args.push(scene.audio.to_string_lossy().into_owned());
    }
    let concat_inputs: String = scenes
        .iter()
        .enumerate()
        .map(|(i, _)| format!("[{}:a]", i + 1))
        .collect();
    let audio_filter = if scenes.len() == 1 {
        "[1:a]loudnorm=I=-16:TP=-1.5:LRA=11[aout]".to_string()
    } else {
        format!(
            "{concat_inputs}concat=n={}:v=0:a=1,loudnorm=I=-16:TP=-1.5:LRA=11[aout]",
            scenes.len()
        )
    };
    args.push("-filter_complex".into());
    args.push(format!("[0:v]format=yuv420p[vout];{audio_filter}"));
    args.push("-map".into());
    args.push("[vout]".into());
    args.push("-map".into());
    args.push("[aout]".into());
    args.push("-c:v".into());
    args.push("libx264".into());
    args.push("-preset".into());
    args.push("veryfast".into());
    args.push("-b:v".into());
    args.push("4500k".into());
    args.push("-r".into());
    args.push("24".into());
    args.push("-c:a".into());
    args.push("aac".into());
    args.push("-b:a".into());
    args.push("128k".into());
    args.push(output.to_string_lossy().into_owned());
    let log_path = media_dir.join("ffmpeg.log");
    let log_file = std::fs::File::create(&log_path).map_err(|e| e.to_string())?;
    let mut child = std::process::Command::new(&ffmpeg)
        .args(&args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(log_file)
        .spawn()
        .map_err(|e| format!("could not start ffmpeg: {e}"))?;
    let mut stdin = child.stdin.take().expect("ffmpeg stdin");
    let smooth = |t: f32| t * t * (3.0 - 2.0 * t);
    for scene in &scenes {
        let shot_secs = scene.duration / scene.shots.len().max(1) as f64;
        let frames_per_shot = ((shot_secs * 24.0) as usize).max(1);
        for (image_path, motion) in &scene.shots {
            let bytes = std::fs::read(image_path).map_err(|e| e.to_string())?;
            let source = image::load_from_memory(&bytes)
                .map_err(|e| e.to_string())?
                .to_rgb8();
            let cover = (width as f32 * 1.15 / source.width() as f32)
                .max(height as f32 * 1.15 / source.height() as f32);
            let tw = ((source.width() as f32 * cover) as u32).max(width);
            let th = ((source.height() as f32 * cover) as u32).max(height);
            let scaled =
                image::imageops::resize(&source, tw, th, image::imageops::FilterType::Triangle);
            for f in 0..frames_per_shot {
                let t = smooth(if frames_per_shot <= 1 {
                    0.0
                } else {
                    f as f32 / (frames_per_shot - 1) as f32
                });
                let zoom = match motion.as_str() {
                    "zoom-out" => 1.08 - 0.08 * t,
                    "pan-left" | "pan-right" => 1.10,
                    _ => 1.0 + 0.08 * t,
                };
                let win_w = ((scaled.width() as f32 / zoom) as u32).max(2);
                let win_h = ((scaled.height() as f32 / zoom) as u32).max(2);
                let max_x = scaled.width().saturating_sub(win_w);
                let max_y = scaled.height().saturating_sub(win_h);
                let x0 = match motion.as_str() {
                    "pan-left" => ((1.0 - t) * max_x as f32) as u32,
                    "pan-right" => (t * max_x as f32) as u32,
                    _ => max_x / 2,
                };
                let y0 = max_y / 2;
                let crop = image::imageops::crop_imm(&scaled, x0, y0, win_w, win_h).to_image();
                let frame = image::imageops::resize(
                    &crop,
                    width,
                    height,
                    image::imageops::FilterType::Triangle,
                );
                stdin
                    .write_all(frame.as_raw())
                    .map_err(|e| format!("writing frames to ffmpeg failed: {e}"))?;
            }
        }
    }
    drop(stdin);
    let status = child.wait().map_err(|e| e.to_string())?;
    if !status.success() {
        let tail: String = std::fs::read_to_string(&log_path)
            .map(|text| {
                let kept: String = text.chars().rev().take(300).collect();
                kept.chars().rev().collect()
            })
            .unwrap_or_default();
        return Err(format!("ffmpeg failed: {tail}"));
    }
    Ok(output.to_string_lossy().into_owned())
}

#[cfg(not(target_os = "android"))]
fn android_compose_video(
    media_dir: &std::path::Path,
    output: &std::path::Path,
    orientation: &str,
    title: &str,
    hook: &str,
) -> Result<String, String> {
    desktop_compose_video(media_dir, output, orientation, title, hook)
}

/// Runs a VideoComposer open/share action for an exported display name
/// (e.g. "ideabox-<plan id>.mp4" in Movies/IdeaBox).
#[cfg(target_os = "android")]
fn android_video_action(method: &str, display_name: &str) -> Result<(), String> {
    let Some(&stored) = ANDROID_VM.get() else {
        return Err("Android runtime not ready".into());
    };
    let vm_ptr = stored as *mut std::ffi::c_void;
    let vm = unsafe { jni::JavaVM::from_raw(vm_ptr.cast()).map_err(|e| e.to_string())? };
    let mut guard = vm
        .attach_current_thread()
        .map_err(|e| format!("attach failed: {e}"))?;
    let env: &mut jni::JNIEnv = &mut guard;
    let _ = env.exception_clear();
    let run = (|| -> Result<(), String> {
        let (class, context) = load_composer_class(env).ok_or("composer class not found")?;
        let name_s = env.new_string(display_name).map_err(|e| e.to_string())?;
        let value = env
            .call_static_method(
                &class,
                method,
                "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
                &[
                    jni::objects::JValue::Object(&context),
                    jni::objects::JValue::Object(&name_s),
                ],
            )
            .map_err(|e| {
                let _ = env.exception_clear();
                format!("video action call failed: {e:?}")
            })?;
        let obj = value.l().map_err(|e| e.to_string())?;
        let jstring = unsafe { jni::objects::JString::from_raw(obj.as_raw()) };
        let java_str = env.get_string(&jstring).map_err(|e| e.to_string())?;
        let text = java_str
            .to_str()
            .map(|s| s.to_string())
            .map_err(|_| "bad player result".to_string())?;
        match text.strip_prefix("ERROR: ") {
            Some(msg) => Err(msg.to_string()),
            None => Ok(()),
        }
    })();
    if run.is_err() {
        let _ = env.exception_clear();
    }
    run
}

#[cfg(target_os = "android")]
fn android_open_video(display_name: &str) -> Result<(), String> {
    android_video_action("openVideoSafe", display_name)
}

#[cfg(target_os = "android")]
fn android_share_video(display_name: &str) -> Result<(), String> {
    android_video_action("shareVideoSafe", display_name)
}

#[cfg(target_os = "android")]
fn android_share_pack(display_name: &str) -> Result<(), String> {
    android_video_action("sharePackSafe", display_name)
}

#[cfg(not(target_os = "android"))]
fn android_open_video(_display_name: &str) -> Result<(), String> {
    Err("Opening videos runs in the Android app".into())
}

#[cfg(not(target_os = "android"))]
fn android_share_video(_display_name: &str) -> Result<(), String> {
    Err("Sharing videos runs in the Android app".into())
}

#[cfg(not(target_os = "android"))]
fn android_share_pack(_display_name: &str) -> Result<(), String> {
    Err("Sharing the pack runs in the Android app".into())
}

/// Copies text to the system clipboard. Android uses the app's
/// ClipboardManager; other platforms keep the snackbar confirmation only.
fn copy_to_clipboard(text: &str) {
    #[cfg(target_os = "android")]
    {
        android_copy_to_clipboard(text);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = text;
    }
}

#[cfg(target_os = "android")]
fn android_copy_to_clipboard(text: &str) -> Option<()> {
    let vm_ptr = *ANDROID_VM.get()? as *mut std::ffi::c_void;
    // SAFETY: the pointer comes from AndroidApp::vm_as_ptr in android_main;
    // the process JavaVM outlives the activity.
    let vm = unsafe { jni::JavaVM::from_raw(vm_ptr.cast()).ok()? };
    let mut guard = vm.attach_current_thread().ok()?;
    let env: &mut jni::JNIEnv = &mut guard;
    let _ = env.exception_clear();
    let result = (|| -> Option<()> {
        let activity_thread = env.find_class("android/app/ActivityThread").ok()?;
        let context = env
            .call_static_method(
                &activity_thread,
                "currentApplication",
                "()Landroid/app/Application;",
                &[],
            )
            .ok()?
            .l()
            .ok()?;
        let context_class = env.find_class("android/content/Context").ok()?;
        let service = env
            .get_static_field(&context_class, "CLIPBOARD_SERVICE", "Ljava/lang/String;")
            .ok()?
            .l()
            .ok()?;
        let clipboard = env
            .call_method(
                &context,
                "getSystemService",
                "(Ljava/lang/String;)Ljava/lang/Object;",
                &[jni::objects::JValue::Object(&service)],
            )
            .ok()?
            .l()
            .ok()?;
        let clip_class = env.find_class("android/content/ClipData").ok()?;
        let label = env.new_string("IdeaBox").ok()?;
        let value = env.new_string(text).ok()?;
        let clip = env
            .call_static_method(
                &clip_class,
                "newPlainText",
                "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;",
                &[
                    jni::objects::JValue::Object(&label),
                    jni::objects::JValue::Object(&value),
                ],
            )
            .ok()?
            .l()
            .ok()?;
        env.call_method(
            &clipboard,
            "setPrimaryClip",
            "(Landroid/content/ClipData;)V",
            &[jni::objects::JValue::Object(&clip)],
        )
        .ok()?;
        Some(())
    })();
    if result.is_none() {
        let _ = env.exception_clear();
    }
    result
}

/// Android entry point: the activity loads this library and calls
/// `android_main` (see `slint::android` module docs).
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
#[allow(improper_ctypes_definitions)] // AndroidApp is the documented entry type.
pub extern "C" fn android_main(app: slint::android::AndroidApp) {
    let seeds = monet_seeds(&app);
    eprintln!("ideabox monet seeds: {seeds:?}");
    init_clipboard(app.vm_as_ptr());
    if let Some(dir) = android_files_dir(&app) {
        init_store_path(dir.join("ideabox-projects.json"));
    }
    let inset = status_bar_dp(&app);
    slint::android::init(app).expect("failed to initialize the Android backend");
    let ui = setup_window();
    {
        use slint::ComponentHandle;
        let theme = ui.global::<Theme>();
        let unpack = |v: i32| ((v >> 16) as u8, (v >> 8) as u8, v as u8);
        let (primary, secondary) = match seeds {
            Some((p, s, _tertiary)) => (unpack(p), unpack(s)),
            None => ((0x67, 0x50, 0xA4), (0x62, 0x5B, 0x71)),
        };
        apply_palettes(&theme, primary, secondary);
    }
    if let Some(dp) = inset {
        ui.set_top_inset(dp);
    }
    ui.show().expect("failed to show the main window");
    slint::run_event_loop_until_quit().expect("event loop failed");
}

#[cfg(test)]
mod palette_tests {
    use super::generate_palettes;

    fn luminance(c: (u8, u8, u8)) -> f64 {
        let ch = |v: u8| {
            let v = v as f64 / 255.0;
            if v <= 0.03928 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * ch(c.0) + 0.7152 * ch(c.1) + 0.0722 * ch(c.2)
    }

    fn contrast(a: (u8, u8, u8), b: (u8, u8, u8)) -> f64 {
        let (x, y) = (luminance(a), luminance(b));
        let (hi, lo) = if x >= y { (x, y) } else { (y, x) };
        (hi + 0.05) / (lo + 0.05)
    }

    #[test]
    fn generated_palettes_meet_m3_contrast() {
        // (text role, background role) per the ROLE_COUNT order in lib.rs.
        const PAIRS: [(usize, usize); 8] = [
            (1, 0), // on-primary on primary (filled buttons)
            (3, 2), // on-primary-container on primary-container (chips)
            (5, 4), // on-secondary-container on secondary-container (selected cards)
            (0, 9), // primary text on surface-low (hashtags on cards)
            (7, 6), // on-surface on surface
            (8, 6), // on-surface-variant on surface (meta text)
            (8, 9), // on-surface-variant on surface-low (meta on cards)
            (7, 9), // on-surface on surface-low
        ];
        let seeds: [((u8, u8, u8), (u8, u8, u8)); 6] = [
            ((0x67, 0x50, 0xA4), (0x62, 0x5B, 0x71)), // baseline purple
            ((0x15, 0x65, 0xC0), (0x47, 0x6F, 0x9E)), // blue
            ((0xE6, 0x51, 0x00), (0xA6, 0x5A, 0x2C)), // orange (failed with naive mixing)
            ((0xF9, 0xA8, 0x25), (0x8D, 0x6E, 0x2F)), // amber/yellow
            ((0x2E, 0x7D, 0x32), (0x5B, 0x7A, 0x5E)), // green
            ((0xAD, 0x14, 0x57), (0x7A, 0x4A, 0x63)), // pink
        ];
        for (p, s) in seeds {
            let [light, dark] = generate_palettes(p, s);
            for (scheme, pal) in [("light", light), ("dark", dark)] {
                for (a, b) in PAIRS {
                    let ratio = contrast(pal[a], pal[b]);
                    assert!(
                        ratio >= 4.5,
                        "{scheme} seed {p:?}/{s:?}: role {a} on {b} = {ratio:.2} < 4.5"
                    );
                }
            }
        }
    }
}
