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
        let title_raw = rs.title.or_else(|| {
            rs.titles
                .and_then(|mut v| if v.is_empty() { None } else { Some(v.remove(0)) })
        }).unwrap_or_default();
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
    let tags: Vec<SharedString> = package
        .hashtags
        .iter()
        .cloned()
        .map(Into::into)
        .collect();
    ui.set_hashtags(ModelRc::new(VecModel::from(tags)));
    ui.set_has_package(true);
    ui.set_package_loading(false);
}

/// Creates the main window and wires the host callbacks.
fn setup_window() -> AppWindow {
    let ui = AppWindow::new().expect("failed to create the main window");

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

    // Clipboard integration is a later milestone; the UI already confirms
    // copies with a snackbar, matching the mock behaviour.
    ui.on_copy_text(|_text| {});

    ui
}

/// Desktop entry point used by `src/main.rs`.
pub fn run_desktop() {
    let ui = setup_window();
    ui.show().expect("failed to show the main window");
    slint::run_event_loop().expect("event loop failed");
}

/// Fetches the wallpaper's Monet seed colors (primary, secondary, tertiary)
/// via `WallpaperManager.getWallpaperColors`, as packed 0xRRGGBB ints.
/// Any JNI failure yields `None` and the static palette is used.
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
        .get_static_field(
            &context_class,
            "WALLPAPER_SERVICE",
            "Ljava/lang/String;",
        )
        .ok()?
        .l()
        .ok()?;
    let _ = wallpaper_obj;
    let resources = env
        .call_method(&context, "getResources", "()Landroid/content/res/Resources;", &[])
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
                .call_method(&resources, "getColor", "(I)I", &[jni::objects::JValue::Int(id)])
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
        .call_method(&context, "getResources", "()Landroid/content/res/Resources;", &[])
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
        .call_method(&resources, "getDimensionPixelSize", "(I)I", &[jni::objects::JValue::Int(id)])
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

/// Android entry point: the activity loads this library and calls
/// `android_main` (see `slint::android` module docs).
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
#[allow(improper_ctypes_definitions)] // AndroidApp is the documented entry type.
pub extern "C" fn android_main(app: slint::android::AndroidApp) {
    let seeds = monet_seeds(&app);
    eprintln!("ideabox monet seeds: {seeds:?}");
    let inset = status_bar_dp(&app);
    slint::android::init(app).expect("failed to initialize the Android backend");
    let ui = setup_window();
    if let Some((primary, secondary, tertiary)) = seeds {
        use slint::ComponentHandle;
        let theme = ui.global::<Theme>();
        let rgb = |v: i32| {
            slint::Color::from_rgb_u8((v >> 16) as u8, (v >> 8) as u8, v as u8)
        };
        theme.set_monet_primary_seed(rgb(primary));
        theme.set_monet_secondary_seed(rgb(secondary));
        theme.set_monet_tertiary_seed(rgb(tertiary));
        theme.set_use_monet(true);
    }
    if let Some(dp) = inset {
        ui.set_top_inset(dp);
    }
    ui.show().expect("failed to show the main window");
    slint::run_event_loop_until_quit().expect("event loop failed");
}
