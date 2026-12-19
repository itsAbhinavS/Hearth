//! Real end-to-end test over the internet: DHT code lookup, iroh connection, join
//! approval, library exchange, play-while-downloading through the stream server.
//!   HEARTH_TEST_VIDEOS="a.mkv" cargo test --test session -- --nocapture

use std::{sync::Arc, time::Duration};

use hearth_lib::{library::Library, net::Net, stream, Emit};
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
    let movie = host_lib.import(video.into(), Arc::new(|_: &str, _: f64| {})).await.unwrap();
    let host = Net::new(host_lib.clone(), emitter("host", host_events.clone())).unwrap();

    let guest_lib = Library::open(&root.join("guest")).unwrap();
    let guest = Net::new(guest_lib.clone(), emitter("guest", guest_events.clone())).unwrap();
    let guest_port = stream::start(guest_lib.clone(), guest.clone()).await.unwrap();

    let t = std::time::Instant::now();
    let code = host.host("Abhinav".into()).await.unwrap();
    println!("hosting with code {code} after {:?}", t.elapsed());

    // Host clicks Accept as soon as the request shows up.
    let host2 = host.clone();
    let he = host_events.clone();
    tokio::spawn(async move {
        loop {
            if he.lock().unwrap().iter().any(|e| e == "join-request") {
                host2.answer_join(true);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });

    let t = std::time::Instant::now();
    let info = guest.join(&code, "Partner".into()).await.unwrap();
    println!("joined {} after {:?}", info.host_name, t.elapsed());
    assert_eq!(info.host_name, "Abhinav");

    let remote = guest.remote_library().await;
    assert_eq!(remote.len(), 1);
    assert_eq!(remote[0].id, movie.id);
    assert_eq!(remote[0].status, "missing");

    // Player asks for the middle of the movie before anything is downloaded.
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

    // Voice frames go both ways as datagrams, even while the movie is downloading.
    for i in 0..20u8 {
        guest.send_voice(vec![0, i, 0xfc, 1, 2, 3]).await;
        host.send_voice(vec![0, i, 0xfc, 4, 5, 6]).await;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let host_voice = host_events.lock().unwrap().iter().filter(|e| *e == "voice").count();
    let guest_voice = guest_events.lock().unwrap().iter().filter(|e| *e == "voice").count();
    println!("voice frames: host got {host_voice}/20, partner got {guest_voice}/20");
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

    // Reopen the guest library: the movie is still there as Ready, nothing to download again.
    let reopened = Library::open(&root.join("guest")).unwrap();
    assert_eq!(reopened.info(&movie.id).unwrap().status, "ready");
    guest.leave().await;
    std::fs::remove_dir_all(&root).ok();
}
