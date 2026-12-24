//! Needs ffmpeg on PATH and a sample video:
//!   HEARTH_TEST_VIDEOS="a.avi;b.mkv" cargo test --test import -- --nocapture

use std::sync::Arc;

use hearth_lib::library::{Library, ProgressFn};

#[tokio::test]
async fn import_makes_a_streamable_copy() {
    let Ok(videos) = std::env::var("HEARTH_TEST_VIDEOS") else {
        eprintln!("HEARTH_TEST_VIDEOS not set, skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("hearth-import-{}", std::process::id()));
    let lib = Library::open(&dir).unwrap();
    for path in videos.split(';') {
        let progress: ProgressFn = Arc::new(|_stage: &str, _p: f64| {});
        let started = std::time::Instant::now();
        let info = lib.import(path.into(), progress).await.unwrap();
        println!("{path} -> {} ({:.0}s, {} bytes) in {:?}", info.id, info.duration, info.size, started.elapsed());
        assert_eq!(info.status, "ready");
        assert!(info.has_thumb);

        // Importing the same file again gives the same ID and doesn't duplicate it.
        let again = lib.import(path.into(), Arc::new(|_: &str, _: f64| {})).await.unwrap();
        assert_eq!(again.id, info.id);
    }
    assert_eq!(lib.list().len(), videos.split(';').count());

    // A fresh Library sees the same videos after a restart.
    let reopened = Library::open(&dir).unwrap();
    assert_eq!(reopened.list().len(), videos.split(';').count());
    std::fs::remove_dir_all(&dir).ok();
}
