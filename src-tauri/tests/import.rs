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

#[tokio::test]
async fn videos_not_opened_for_28_days_are_removed() {
    let Ok(videos) = std::env::var("HEARTH_TEST_VIDEOS") else {
        eprintln!("HEARTH_TEST_VIDEOS not set, skipping");
        return;
    };
    use hearth_lib::library::{now_secs, UNUSED_DAYS};
    let path = videos.split(';').next().unwrap();
    let dir = std::env::temp_dir().join(format!("hearth-unused-{}", std::process::id()));
    let day = 86_400;
    let lib = Library::open(&dir).unwrap();
    let old = lib.import(path.into(), "Old trip", Arc::new(|_: &str, _: f64| {})).await.unwrap();
    let opened = dir.join("library").join(&old.id).join("opened");
    assert!(opened.exists(), "adding a video counts as opening it");

    // A second video, partly downloaded and opened today.
    let mut fresh = lib.manifest(&old.id).unwrap();
    fresh.id = blake3::hash(b"another video").to_hex().to_string();
    fresh.title = "Fresh one".into();
    lib.create_partial(fresh.clone()).unwrap();

    // The first was last opened 29 days ago; a library from before Hearth kept track
    // (no "opened" file) counts from today.
    std::fs::write(&opened, (now_secs() - 29 * day).to_string()).unwrap();
    std::fs::remove_file(dir.join("library").join(&fresh.id).join("opened")).unwrap();
    drop(lib);
    let lib = Library::open(&dir).unwrap();
    let cutoff = now_secs() - UNUSED_DAYS * day;
    assert_eq!(lib.unused_since(cutoff), vec![(old.id.clone(), "Old trip".to_string())]);

    // Opening it again resets the clock.
    lib.touch(&old.id);
    assert!(lib.unused_since(cutoff).is_empty());
    std::fs::write(&opened, (now_secs() - 29 * day).to_string()).unwrap();
    drop(lib);

    // The app's check removes only the one nobody opened, from memory and disk.
    let lib = Library::open(&dir).unwrap();
    let net = hearth_lib::net::Net::new(lib.clone(), Arc::new(|_: &str, _| {}), &dir).await.unwrap();
    let removed = net.remove_unused(UNUSED_DAYS * day).await;
    assert_eq!(removed, vec!["Old trip".to_string()]);
    assert!(lib.info(&old.id).is_none());
    assert!(lib.info(&fresh.id).is_some(), "opened recently, kept");
    assert!(!dir.join("library").join(&old.id).exists());
    // Day 27 is still fine.
    std::fs::write(dir.join("library").join(&fresh.id).join("opened"), (now_secs() - 27 * day).to_string()).unwrap();
    let lib2 = Library::open(&dir).unwrap();
    assert!(lib2.unused_since(now_secs() - UNUSED_DAYS * day).is_empty());
    net.shutdown().await;
    drop(net);
    std::fs::remove_dir_all(&dir).ok();
}
