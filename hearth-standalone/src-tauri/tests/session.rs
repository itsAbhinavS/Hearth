//! Real end-to-end test over the internet with three people: joining with an invite,
//! iroh connections, everyone's videos in one room, watching them straight from their
//! owner's file (a guest's video passed on through the host), nothing written to disk,
//! then a remembered guest coming back without an invite.
//!   HEARTH_TEST_VIDEOS="a.mp4" cargo test --test session -- --nocapture

use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use hearth_lib::{library::Library, net::Net, partners, stream, Emit};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

type Events = Arc<Mutex<Vec<(String, Value)>>>;

fn emitter(tag: &'static str, events: Events) -> Emit {
    Arc::new(move |name, payload| {
        if name != "voice" {
            println!("[{tag}] {name} {payload}");
        }
        events.lock().unwrap().push((name.to_string(), payload));
    })
}

fn count(ev: &Events, name: &str) -> usize {
    ev.lock().unwrap().iter().filter(|(e, _)| e == name).count()
}

/// GET from the local stream server: (status line, body).
async fn get(port: u16, path: &str, range: Option<&str>) -> (String, Vec<u8>) {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let range = range.map(|r| format!("Range: bytes={r}\r\n")).unwrap_or_default();
    let req = format!("GET {path} HTTP/1.1\r\nHost: x\r\n{range}Connection: close\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    let head_end = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&buf[..head_end]).lines().next().unwrap().to_string();
    (head, buf[head_end + 4..].to_vec())
}

/// Every file under `dir` and its size: what Hearth keeps on disk.
fn files(dir: &Path) -> Vec<(String, u64)> {
    let mut out = vec![];
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(files(&p));
        } else {
            out.push((p.display().to_string(), e.metadata().map(|m| m.len()).unwrap_or(0)));
        }
    }
    out
}

/// Let in everyone who asks, as soon as they ask (with Remember ticked).
fn let_everyone_in(host: Arc<Net>, events: Events) {
    tokio::spawn(async move {
        let mut seen = 0;
        loop {
            let asks: Vec<u64> = events
                .lock()
                .unwrap()
                .iter()
                .filter(|(e, _)| e == "join-request")
                .filter_map(|(_, p)| p.get("id").and_then(Value::as_u64))
                .collect();
            for id in asks.iter().skip(seen) {
                host.answer_join(*id, true, true);
            }
            seen = asks.len();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn everyone_watches_from_the_owners_file() {
    let Ok(videos) = std::env::var("HEARTH_TEST_VIDEOS") else {
        eprintln!("HEARTH_TEST_VIDEOS not set, skipping");
        return;
    };
    let file = std::path::PathBuf::from(videos.split(';').next().unwrap());
    let original = std::fs::read(&file).unwrap();
    let size = original.len() as u64;
    let root = std::env::temp_dir().join(format!("hearth-session-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);

    let host_ev: Events = Arc::default();
    let meera_ev: Events = Arc::default();
    let riya_ev: Events = Arc::default();

    // The host and Meera each add the video where it is.
    let host_lib = Library::open(&root.join("host")).unwrap();
    let hosts = host_lib.add(&file, "Abhinav's clip", 60.0, b"poster").unwrap();
    let host = Net::new(host_lib.clone(), emitter("host", host_ev.clone()), &root.join("host")).await.unwrap();
    host.set_name("Abhinav".into());
    let host_port = stream::start(host_lib.clone(), host.clone()).await.unwrap();

    let meera_lib = Library::open(&root.join("meera")).unwrap();
    let meeras = meera_lib.add(&file, "Meera's clip", 60.0, &[]).unwrap();
    let meera = Net::new(meera_lib.clone(), emitter("meera", meera_ev.clone()), &root.join("meera")).await.unwrap();
    meera.set_name("Meera".into());

    let riya_lib = Library::open(&root.join("riya")).unwrap();
    let riya = Net::new(riya_lib.clone(), emitter("riya", riya_ev.clone()), &root.join("riya")).await.unwrap();
    riya.set_name("Riya".into());
    let riya_port = stream::start(riya_lib.clone(), riya.clone()).await.unwrap();

    let invite = host.host("Abhinav".into()).await.unwrap();
    let_everyone_in(host.clone(), host_ev.clone());
    let t = std::time::Instant::now();
    meera.join(&invite, "Meera".into()).await.unwrap();
    riya.join(&invite, "Riya".into()).await.unwrap();
    println!("both joined after {:?}", t.elapsed());

    // Riya sees both videos, with whose each is.
    let t = std::time::Instant::now();
    let list = loop {
        let list = riya.room_videos().await;
        if list.len() == 2 {
            break list;
        }
        assert!(t.elapsed() < Duration::from_secs(20), "Riya never saw both videos: {list:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let owner = |id: &str| list.iter().find(|m| m.id == id).map(|m| m.owner_name.clone()).unwrap();
    assert_eq!(owner(&hosts.id), "Abhinav");
    assert_eq!(owner(&meeras.id), "Meera");
    assert!(list.iter().all(|m| !m.mine && m.status == "ready"));
    // Meera sees her own as hers.
    let t = std::time::Instant::now();
    while !meera.room_videos().await.iter().any(|m| m.id == meeras.id && m.mine) {
        assert!(t.elapsed() < Duration::from_secs(10));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Riya plays from the middle of the host's video: straight from the host's file.
    let mid = size / 2;
    let t = std::time::Instant::now();
    let (head, body) = get(riya_port, &format!("/movie/{}", hosts.id), Some(&format!("{mid}-{}", mid + 300_000))).await;
    println!("middle of the host's video in {:?}: {head}", t.elapsed());
    assert!(head.starts_with("HTTP/1.1 206"), "{head}");
    assert!(body == original[mid as usize..=mid as usize + 300_000]);

    // Riya watches Meera's video: Meera's file, passed on by the host. The whole thing.
    let t = std::time::Instant::now();
    let (head, body) = get(riya_port, &format!("/movie/{}", meeras.id), None).await;
    let secs = t.elapsed().as_secs_f64();
    println!("all of Meera's video through the host: {head}, {:.1} MB in {secs:.1}s", size as f64 / 1e6);
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    assert!(body == original, "Meera's video arrived different: {} of {} bytes", body.len(), original.len());

    // The host watches Meera's video too (from memory where it already passed it on).
    let (head, body) = get(host_port, &format!("/movie/{}", meeras.id), Some("0-99999")).await;
    assert!(head.starts_with("HTTP/1.1 206") && body == original[..100_000], "{head}");

    // Posters come from the owner: the host's, through the stream server.
    let (head, body) = get(riya_port, &format!("/thumb/{}", hosts.id), None).await;
    assert!(head.starts_with("HTTP/1.1 200") && body == b"poster", "{head}");

    // Nothing was downloaded: everyone's data folder holds only small files.
    for who in ["host", "meera", "riya"] {
        let total: u64 = files(&root.join(who)).iter().map(|(_, n)| n).sum();
        println!("{who} keeps {total} bytes on disk");
        assert!(total < 64 * 1024, "{who} kept {total} bytes: {:?}", files(&root.join(who)));
    }

    // Sync and voice still go everywhere.
    host.send_sync(json!({ "type": "hello-from-host" })).await.unwrap();
    riya.send_sync(json!({ "type": "hello-from-riya" })).await.unwrap();
    for i in 0..20u8 {
        riya.send_voice(vec![0, i, 0xfc, 1, 2, 3]).await;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(count(&host_ev, "voice") >= 18 && count(&meera_ev, "voice") >= 18, "voice didn't reach everyone");
    assert!(count(&riya_ev, "sync") > 0 && count(&host_ev, "sync") > 0);

    // Meera forgets her video: it leaves the room, and her file is untouched.
    meera.delete_video(&meeras.id).await.unwrap();
    let t = std::time::Instant::now();
    while riya.room_videos().await.iter().any(|m| m.id == meeras.id) {
        assert!(t.elapsed() < Duration::from_secs(10), "Meera's video stayed in the room");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(std::fs::metadata(&file).unwrap().len(), size);
    assert!(riya.chunk(&meeras.id, 0).await.is_err());

    // Meera adds it back, then leaves: her video goes with her.
    meera_lib.add(&file, "Meera's clip", 60.0, &[]).unwrap();
    meera.library_changed().await;
    let t = std::time::Instant::now();
    while riya.room_videos().await.len() != 2 {
        assert!(t.elapsed() < Duration::from_secs(10), "Meera's video didn't come back");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    meera.leave().await;
    let t = std::time::Instant::now();
    while riya.room_videos().await.len() != 1 {
        assert!(t.elapsed() < Duration::from_secs(10), "Meera's video stayed after she left");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Host ends the room: Riya is told.
    riya.leave().await;
    host.leave().await;

    // ---- A remembered guest comes back with no invite and no prompt.
    assert!(host.partners().iter().any(|p| p.name == "Meera"));
    let host_id = host.id().to_string();
    let st = meera.partners_status().await;
    assert!(st[0].online && !st[0].hosting);
    let err = meera.join_partner(&host_id, "Meera".into()).await.unwrap_err();
    assert!(err.to_string().contains("isn't hosting"));
    host.host("Abhinav".into()).await.unwrap();
    let requests = count(&host_ev, "join-request");
    let info = meera.join_partner(&host_id, "Meera".into()).await.unwrap();
    assert_eq!(info.host_name, "Abhinav");
    assert_eq!(count(&host_ev, "join-request"), requests, "remembered guest was asked again");

    // A stranger's app gets no presence answer.
    let stranger_dir = root.join("stranger");
    let stranger = Net::new(Library::open(&stranger_dir).unwrap(), emitter("stranger", Arc::default()), &stranger_dir).await.unwrap();
    assert!(stranger.partners_status().await.is_empty());
    assert_eq!(partners::identity(&root.join("host")).unwrap().public(), host.id());

    meera.leave().await;
    host.leave().await;
    std::fs::remove_dir_all(&root).ok();
}
