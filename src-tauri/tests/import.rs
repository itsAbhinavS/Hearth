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
        let info = lib.import(path.into(), "", progress).await.unwrap();
        println!("{path} -> {} ({:.0}s, {} bytes) in {:?}", info.id, info.duration, info.size, started.elapsed());
        assert_eq!(info.status, "ready");
        assert!(info.has_thumb);

        // Importing the same file again gives the same ID and doesn't duplicate it.
        let again = lib.import(path.into(), "", Arc::new(|_: &str, _: f64| {})).await.unwrap();
        assert_eq!(again.id, info.id);
    }
    assert_eq!(lib.list().len(), videos.split(';').count());

    // A fresh Library sees the same videos after a restart.
    let reopened = Library::open(&dir).unwrap();
    assert_eq!(reopened.list().len(), videos.split(';').count());
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn named_upload_and_delete() {
    let Ok(videos) = std::env::var("HEARTH_TEST_VIDEOS") else {
        eprintln!("HEARTH_TEST_VIDEOS not set, skipping");
        return;
    };
    let path = videos.split(';').next().unwrap();
    let dir = std::env::temp_dir().join(format!("hearth-named-{}", std::process::id()));
    let lib = Library::open(&dir).unwrap();
    // The name typed in the upload pop-up, tidied to one line.
    let info = lib.import(path.into(), "  Our trip\nto the hills  ", Arc::new(|_: &str, _: f64| {})).await.unwrap();
    assert_eq!(info.title, "Our trip to the hills");

    // Deleting works even while the file is open (the player, an upload to a guest).
    let open = std::fs::File::open(lib.movie_path(&info.id)).unwrap();
    assert!(lib.delete(&info.id).unwrap());
    assert!(lib.list().is_empty());
    assert!(!lib.delete(&info.id).unwrap(), "already gone");
    drop(open);
    // Nothing comes back after a restart, and the folder is cleaned up.
    let reopened = Library::open(&dir).unwrap();
    assert!(reopened.list().is_empty());
    let left: Vec<_> = std::fs::read_dir(dir.join("library")).unwrap().flatten().collect();
    assert!(left.is_empty(), "left behind: {left:?}");
    // And it can be added again.
    let again = reopened.import(path.into(), "", Arc::new(|_: &str, _: f64| {})).await.unwrap();
    assert_eq!(again.id, info.id);
    std::fs::remove_dir_all(&dir).ok();
}
