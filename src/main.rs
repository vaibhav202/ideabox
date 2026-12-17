//! Desktop binary entry point. The Android activity entry point lives in
//! `lib.rs` (`android_main`); both share the Slint UI and host logic there.

fn main() {
    idea_machine::run_desktop();
}
