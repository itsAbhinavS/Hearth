//! A host with no window, for testing the Android app (.github/workflows/standalone.yml):
//! adds one video, opens a room as "Abhinav", lets everyone in, and passes the room's
//! sync messages over stdin / stdout, one JSON object per line. scripts/test-host.ts
//! runs the host's playback clock (src/sync.ts) on them, as Hearth's window would.
//!
//!   cargo run --example test_host -- <video.mp4> <seconds>
//!
//! Out: {"invite": …}, {"sync": …} for each message from a guest, {"members": […]}
//! twice a second. In: a sync message to send to the room.

use std::{
    io::Write,
    sync::{Arc, Mutex},
    time::Duration,
};

use hearth_lib::{library::Library, net::Net, Emit};
use serde_json::{json, Value};
use tokio::io::AsyncBufReadExt;

fn say(out: &Mutex<std::io::Stdout>, v: Value) {
    let mut o = out.lock().unwrap();
    let _ = writeln!(o, "{v}");
    let _ = o.flush();
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let video = std::path::PathBuf::from(args.next().expect("usage: test_host <video> <seconds>"));
    let duration: f64 = args.next().and_then(|d| d.parse().ok()).unwrap_or(0.0);
    let dir = std::env::temp_dir().join(format!("hearth-test-host-{}", std::process::id()));
    let library = Library::open(&dir)?;
    library.add(&video, "Northern lights", duration, &[])?;

    let out = Arc::new(Mutex::new(std::io::stdout()));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, Value)>();
    let emit: Emit = Arc::new(move |name, payload| {
        let _ = tx.send((name.to_string(), payload));
    });
    let net = Net::new(library, emit, &dir).await?;
    net.set_name("Abhinav".into());
    let invite = net.host("Abhinav".into()).await?;
    say(&out, json!({ "invite": invite }));

    // Everyone who asks gets in; guests' sync messages go to the clock.
    let (n, o) = (net.clone(), out.clone());
    tokio::spawn(async move {
        while let Some((name, payload)) = rx.recv().await {
            match name.as_str() {
                "join-request" => {
                    if let Some(id) = payload.get("id").and_then(Value::as_u64) {
                        eprintln!("letting in {}", payload.get("name").and_then(Value::as_str).unwrap_or("?"));
                        n.answer_join(id, true, false);
                    }
                }
                "sync" => say(&o, json!({ "sync": payload })),
                "voice" => {}
                _ => eprintln!("{name} {payload}"),
            }
        }
    });
    let (n, o) = (net.clone(), out.clone());
    tokio::spawn(async move {
        loop {
            say(&o, json!({ "members": n.room_members().await }));
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });

    // The clock's messages to the room.
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        match serde_json::from_str::<Value>(&line) {
            Ok(v) => net.send_sync(v).await?,
            Err(e) => eprintln!("bad line from the clock: {e}"),
        }
    }
    net.leave().await;
    Ok(())
}
