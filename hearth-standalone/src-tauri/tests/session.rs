//! Real end-to-end test over the internet: joining with an invite, iroh connection,
//! join approval, library exchange, play-while-downloading through the stream server,
//! then a remembered guest coming back without an invite.
//!   HEARTH_TEST_VIDEOS="a.mkv" cargo test --test session -- --nocapture

use std::{sync::Arc, time::Duration};

use hearth_lib::{library::Library, net::Net, partners, stream, Emit};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn emitter(tag: &'static str, events: Arc<std::sync::Mutex<Vec<String>>>) -> Emit {
    Arc::new(move |name, payload| {
        if name != "download-progress" && name != "voice" {
            println!("[{tag}] {name} {payload}");
        }
        events.lock().unwrap().push(name.to_string());
    })
}

/// GET a byte range from the local stream server, returns (status line, body length).
async fn get_range(port: u16, id: &str, range: &str) -> (String, usize) {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let req = format!("GET /movie/{id} HTTP/1.1\r\nHost: x\r\nRange: bytes={range}\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    let text_end = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&buf[..text_end]).to_string();
    let body = &buf[text_end + 4..];
    // chunked or plain: just count bytes after headers roughly for plain responses
    (head.lines().next().unwrap().to_string() + "\n" + &head, body.len())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_join_and_stream() {
    let Ok(videos) = std::env::var("HEARTH_TEST_VIDEOS") else {
        eprintln!("HEARTH_TEST_VIDEOS not set, skipping");
        return;
    };
    let video = videos.split(';').next().unwrap().to_string();
    let root = std::env::temp_dir().join(format!("hearth-session-{}", std::process::id()));

    let host_events = Arc::new(std::sync::Mutex::new(vec![]));
    let guest_events = Arc::new(std::sync::Mutex::new(vec![]));

    let host_lib = Library::open(&root.join("host")).unwrap();
    let movie = host_lib.import(video.into(), "", Arc::new(|_: &str, _: f64| {})).await.unwrap();
    let host = Net::new(host_lib.clone(), emitter("host", host_events.clone()), &root.join("host")).await.unwrap();
    host.set_name("Abhinav".into());

    let guest_lib = Library::open(&root.join("guest")).unwrap();
    let guest = Net::new(guest_lib.clone(), emitter("guest", guest_events.clone()), &root.join("guest")).await.unwrap();
    guest.set_name("Meera".into());
    let guest_port = stream::start(guest_lib.clone(), guest.clone()).await.unwrap();

    let t = std::time::Instant::now();
    let invite = host.host("Abhinav".into()).await.unwrap();
    println!("hosting, invite {invite} after {:?}", t.elapsed());

    // Host clicks "Let them in" (with Remember ticked) as soon as the request shows up.
    let host2 = host.clone();
    let he = host_events.clone();
    tokio::spawn(async move {
        loop {
            if he.lock().unwrap().iter().any(|e| e == "join-request") {
                // The first join request this host has seen has id 1.
                host2.answer_join(1, true, true);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });

    let t = std::time::Instant::now();
    let info = guest.join(&invite, "Meera".into()).await.unwrap();
    println!("joined {} after {:?}", info.host_name, t.elapsed());
    assert_eq!(info.host_name, "Abhinav");

    let remote = guest.remote_library().await;
    assert_eq!(remote.len(), 1);
    assert_eq!(remote[0].id, movie.id);
    assert_eq!(remote[0].status, "missing");

    // Player asks for the middle of the video before anything is downloaded.
    let mid = movie.size / 2;
    let t = std::time::Instant::now();
    let (head, len) = get_range(guest_port, &movie.id, &format!("{mid}-{}", mid + 300_000)).await;
    println!("range from the middle served in {:?}: {}", t.elapsed(), head.lines().next().unwrap());
    assert!(head.starts_with("HTTP/1.1 206"));
    assert_eq!(len, 300_001);
    let partial = guest_lib.info(&movie.id).unwrap();
    println!("guest has {:.1}% after the first range", partial.progress * 100.0);

    // Sync messages both ways.
    host.send_sync(json!({ "type": "hello-from-host" })).await.unwrap();
    guest.send_sync(json!({ "type": "hello-from-guest" })).await.unwrap();

    // Voice frames go both ways as datagrams, even while the video is downloading.
    for i in 0..20u8 {
        guest.send_voice(vec![0, i, 0xfc, 1, 2, 3]).await;
        host.send_voice(vec![0, i, 0xfc, 4, 5, 6]).await;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let host_voice = host_events.lock().unwrap().iter().filter(|e| *e == "voice").count();
    let guest_voice = guest_events.lock().unwrap().iter().filter(|e| *e == "voice").count();
    println!("voice frames: host got {host_voice}/20, guest got {guest_voice}/20");
    assert!(host_voice >= 18 && guest_voice >= 18);

    // The rest downloads in the background.
    let t = std::time::Instant::now();
    loop {
        if guest_lib.is_complete(&movie.id) {
            break;
        }
        assert!(t.elapsed() < Duration::from_secs(240), "download too slow");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let secs = t.elapsed().as_secs_f64();
    println!("full download {:.1} MB in {secs:.1}s ({:.1} MB/s)", movie.size as f64 / 1e6, movie.size as f64 / 1e6 / secs);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(guest_lib.info(&movie.id).unwrap().status, "ready");

    // Same file on both sides.
    let a = std::fs::read(host_lib.movie_path(&movie.id)).unwrap();
    let b = std::fs::read(guest_lib.movie_path(&movie.id)).unwrap();
    assert!(a == b, "files differ");

    assert!(guest_events.lock().unwrap().iter().any(|e| e == "sync"));
    assert!(host_events.lock().unwrap().iter().any(|e| e == "sync"));

    // Host leaves: guest gets told.
    host.leave().await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(guest_events.lock().unwrap().iter().any(|e| e == "session-ended"));

    // Reopen the guest library: the video is still there as Ready, nothing to download again.
    let reopened = Library::open(&root.join("guest")).unwrap();
    assert_eq!(reopened.info(&movie.id).unwrap().status, "ready");

    // ---- Remembered guest: both sides remembered each other.
    assert_eq!(host.partners().len(), 1);
    assert_eq!(host.partners()[0].name, "Meera");
    assert_eq!(guest.partners().len(), 1);
    assert_eq!(guest.partners()[0].id, host.id().to_string());
    assert_eq!(guest.partners()[0].name, "Abhinav");
    let host_id = host.id().to_string();
    let count = |ev: &Arc<std::sync::Mutex<Vec<String>>>, name: &str| ev.lock().unwrap().iter().filter(|e| *e == name).count();

    // Host is idle: the guest sees them online, not hosting, and a direct join says so.
    let t = std::time::Instant::now();
    let st = guest.partners_status().await;
    println!("presence while host is idle ({:?}): {st:?}", t.elapsed());
    assert!(st[0].online && !st[0].hosting);
    let err = guest.join_partner(&host_id, "Meera".into()).await.unwrap_err();
    println!("join while not hosting: {err}");
    assert!(err.to_string().contains("isn't hosting"));

    // Host opens a room: the guest's app hears about it without asking.
    let heard = count(&guest_events, "partner-presence");
    host.host("Abhinav".into()).await.unwrap();
    let t = std::time::Instant::now();
    while count(&guest_events, "partner-presence") == heard {
        assert!(t.elapsed() < Duration::from_secs(15), "guest never heard the host opened a room");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    println!("guest heard the room opened {:?} after hosting", t.elapsed());
    assert!(guest.partners_status().await[0].hosting);

    // The guest comes back: no invite, no prompt on the host.
    let requests = count(&host_events, "join-request");
    let t = std::time::Instant::now();
    let info = guest.join_partner(&host_id, "Meera".into()).await.unwrap();
    println!("rejoined without an invite after {:?}", t.elapsed());
    assert_eq!(info.host_name, "Abhinav");
    assert_eq!(count(&host_events, "join-request"), requests, "remembered guest was asked again");
    assert_eq!(guest.remote_library().await.len(), 1);

    // A stranger's app gets no presence answer.
    let stranger_dir = root.join("stranger");
    let stranger = Net::new(Library::open(&stranger_dir).unwrap(), emitter("stranger", Arc::default()), &stranger_dir).await.unwrap();
    assert!(stranger.partners_status().await.is_empty());

    // Identity survives a restart, so the guest can still find this device.
    assert_eq!(partners::identity(&root.join("host")).unwrap().public(), host.id());

    guest.leave().await;
    host.leave().await;
    std::fs::remove_dir_all(&root).ok();
}
