//! A download cut off halfway (twice, in two different ways) carries on after the
//! reconnect and ends with a file whose every chunk matches the host's hash.
//!   HEARTH_TEST_VIDEOS="a.mkv" cargo test --test resume_download -- --nocapture
//! Own test binary because it slows the host's upload for the whole process.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use hearth_lib::{library::Library, net::Net, Emit};
use serde_json::Value;

type Log = Arc<Mutex<Vec<(String, Value)>>>;

fn emitter(tag: &'static str, log: Log) -> Emit {
    Arc::new(move |ev, payload| {
        if ev != "voice" && ev != "download-progress" {
            println!("  [{tag}] {ev} {payload}");
        }
        log.lock().unwrap().push((ev.to_string(), payload));
    })
}

async fn wait_for(log: &Log, what: impl Fn(&str, &Value) -> bool, within: Duration) {
    let t = Instant::now();
    while !log.lock().unwrap().iter().any(|(e, v)| what(e, v)) {
        assert!(t.elapsed() < within, "timed out");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn download_survives_two_dropouts() {
    let Ok(videos) = std::env::var("HEARTH_TEST_VIDEOS") else {
        eprintln!("HEARTH_TEST_VIDEOS not set, skipping");
        return;
    };
    // ~6 s for a 60 MB video, so there's time to cut it off in the middle.
    unsafe { std::env::set_var("HEARTH_THROTTLE_KBPS", "10000") };
    let root = std::env::temp_dir().join(format!("hearth-resume-{}", std::process::id()));

    let host_lib = Library::open(&root.join("host")).unwrap();
    let movie = host_lib.import(videos.split(';').next().unwrap().into(), "", Arc::new(|_: &str, _: f64| {})).await.unwrap();
    let host_log: Log = Arc::default();
    let host = Net::new(host_lib.clone(), emitter("host", host_log.clone()), &root.join("host")).await.unwrap();

    let guest_lib = Library::open(&root.join("guest")).unwrap();
    let guest_log: Log = Arc::default();
    let guest = Net::new(guest_lib.clone(), emitter("guest", guest_log.clone()), &root.join("guest")).await.unwrap();

    let invite = host.host("Abhinav".into()).await.unwrap();
    let h = host.clone();
    let hl = host_log.clone();
    tokio::spawn(async move {
        wait_for(&hl, |e, _| e == "join-request", Duration::from_secs(60)).await;
        let id = hl.lock().unwrap().iter().find(|(e, _)| e == "join-request").unwrap().1["id"].as_u64().unwrap();
        h.answer_join(id, true, false);
    });
    guest.join(&invite, "Meera".into()).await.unwrap();

    let progress = |lib: &Library| lib.info(&movie.id).map(|i| i.progress).unwrap_or(0.0);
    let t = Instant::now();
    guest.ensure_download(&movie.id).await.unwrap();

    // Dropout 1 at ~25 %: the connection breaks outright.
    while progress(&guest_lib) < 0.25 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let at = progress(&guest_lib);
    println!("breaking the connection at {:.0}%", at * 100.0);
    guest.debug_break_connection().await;
    wait_for(&guest_log, |e, v| e == "connection" && v["state"] == "connected", Duration::from_secs(40)).await;
    assert!(progress(&guest_lib) >= at, "nothing downloaded was thrown away");

    // Dropout 2 at ~60 %: the host's network goes silent.
    while progress(&guest_lib) < 0.6 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    println!("host goes silent at {:.0}%", progress(&guest_lib) * 100.0);
    host.debug_go_silent().await;
    let reconnects = |l: &Log| l.lock().unwrap().iter().filter(|(e, v)| e == "connection" && v["state"] == "connected").count();
    let t2 = Instant::now();
    while reconnects(&guest_log) < 2 {
        assert!(t2.elapsed() < Duration::from_secs(60), "second reconnect");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Finishes by itself, and the file is exactly the host's.
    let t3 = Instant::now();
    while !guest_lib.is_complete(&movie.id) {
        assert!(t3.elapsed() < Duration::from_secs(120), "download never finished ({:.0}%)", progress(&guest_lib) * 100.0);
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    println!("complete after {:?} including two dropouts", t.elapsed());
    let lib = guest_lib.clone();
    let id = movie.id.clone();
    let same = tokio::task::spawn_blocking(move || lib.verify_full(&id)).await.unwrap().unwrap();
    assert!(same, "the downloaded file hashes to the host's video id");
    assert_eq!(
        std::fs::metadata(guest_lib.movie_path(&movie.id)).unwrap().len(),
        std::fs::metadata(host_lib.movie_path(&movie.id)).unwrap().len()
    );

    // The guest deletes their copy: the host still has it, so it shows as not
    // downloaded and can be downloaded again.
    guest.delete_video(&movie.id).await.unwrap();
    assert!(guest_lib.info(&movie.id).is_none());
    let listed = guest.remote_library().await;
    assert_eq!(listed.iter().find(|m| m.id == movie.id).map(|m| m.status), Some("missing"));

    // Deleted halfway through a download: the download stops and nothing comes back.
    guest.ensure_download(&movie.id).await.unwrap();
    while progress(&guest_lib) < 0.3 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    guest.delete_video(&movie.id).await.unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(guest_lib.info(&movie.id).is_none(), "a stopped download doesn't bring it back");

    // Downloading again from the start works.
    guest.ensure_download(&movie.id).await.unwrap();
    let t4 = Instant::now();
    while !guest_lib.is_complete(&movie.id) {
        assert!(t4.elapsed() < Duration::from_secs(120), "second download never finished");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    println!("downloaded again after deleting it");

    // The host deletes it too: it leaves the guest's view of the host's library.
    guest.delete_video(&movie.id).await.unwrap();
    host.delete_video(&movie.id).await.unwrap();
    let t5 = Instant::now();
    while guest.remote_library().await.iter().any(|m| m.id == movie.id) {
        assert!(t5.elapsed() < Duration::from_secs(10), "host's delete never reached the guest");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(guest.ensure_download(&movie.id).await.is_err(), "gone from both: nothing to download");
    let _ = std::fs::remove_dir_all(&root);
}
