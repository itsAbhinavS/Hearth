//! Many-people and failure scenarios, run with real app cores talking over the
//! internet (iroh relays), the same way two computers would:
//!   cargo test --test scenarios -- --nocapture --test-threads 4
//!
//! Each test starts its own set of "computers" (Net instances with their own data
//! folder and device key) and checks what both sides see.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use hearth_lib::{invite, library::Library, net::Net, Emit};
use serde_json::{json, Value};

type Log = Arc<Mutex<Vec<(String, Value)>>>;

struct App {
    name: &'static str,
    net: Arc<Net>,
    log: Log,
}

async fn app(test: &str, name: &'static str) -> App {
    let dir = std::env::temp_dir().join(format!("hearth-scn-{}-{test}-{name}-{}", std::process::id(), rand_suffix()));
    let lib = Library::open(&dir).unwrap();
    let log: Log = Arc::new(Mutex::new(vec![]));
    let l = log.clone();
    let emit: Emit = Arc::new(move |ev, payload| {
        if ev != "voice" && ev != "download-progress" && ev != "partner-presence" {
            println!("  [{name}] {ev} {payload}");
        }
        l.lock().unwrap().push((ev.to_string(), payload));
    });
    let net = Net::new(lib, emit, &dir).await.unwrap();
    net.set_name(name.into());
    App { name, net, log }
}

fn rand_suffix() -> u32 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    N.fetch_add(1, Ordering::SeqCst)
}

impl App {
    fn count(&self, ev: &str) -> usize {
        self.log.lock().unwrap().iter().filter(|(e, _)| e == ev).count()
    }


    /// Waits until the `n`-th `ev` (1-based) whose payload matches shows up.
    async fn wait_nth(&self, ev: &str, n: usize, matches: impl Fn(&Value) -> bool, within: Duration) -> Value {
        let t = Instant::now();
        loop {
            let found: Vec<Value> = self.log.lock().unwrap().iter().filter(|(e, v)| e == ev && matches(v)).map(|(_, v)| v.clone()).collect();
            if found.len() >= n {
                return found[n - 1].clone();
            }
            assert!(t.elapsed() < within, "[{}] waited {within:?} for {ev} #{n}", self.name);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn wait(&self, ev: &str, within: Duration) -> Value {
        self.wait_nth(ev, self.count(ev) + 1, |_| true, within).await
    }

    async fn wait_any(&self, ev: &str, matches: impl Fn(&Value) -> bool, within: Duration) -> Value {
        self.wait_nth(ev, 1, matches, within).await
    }

    async fn state(&self) -> String {
        self.net.debug_state().await
    }
}

/// The host answers every join prompt after `delay`.
fn auto_answer(host: &App, accept: bool, remember: bool, delay: Duration) {
    let net = host.net.clone();
    let log = host.log.clone();
    tokio::spawn(async move {
        let mut seen = 0;
        loop {
            let n = log.lock().unwrap().iter().filter(|(e, _)| e == "join-request").count();
            if n > seen {
                seen = n;
                tokio::time::sleep(delay).await;
                net.answer_join(accept, remember);
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    });
}

async fn joined_pair(test: &str) -> (App, App, String) {
    let host = app(test, "Abhinav").await;
    let guest = app(test, "Meera").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();
    auto_answer(&host, true, false, Duration::ZERO);
    let info = guest.net.join(&inv, "Meera".into()).await.unwrap();
    assert_eq!(info.host_name, "Abhinav");
    host.wait_any("peer", |v| v["online"] == true, Duration::from_secs(5)).await;
    (host, guest, inv)
}

const SHORT: Duration = Duration::from_secs(5);
const LONG: Duration = Duration::from_secs(30);

// ---------------------------------------------------------------------------- joining

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invite_join_leave_and_next_guest() {
    let (host, guest, inv) = joined_pair("basic").await;
    assert_eq!(host.state().await, "hosting seat=Meera connected=true asking=false");
    assert_eq!(guest.state().await, "guest of Abhinav connected=true");

    // Guest leaves: the host sees them go (not "reconnecting") and the seat frees up.
    guest.net.leave().await;
    let gone = host.wait_any("peer", |v| v["online"] == false, SHORT).await;
    assert_eq!(gone["reconnecting"], false);
    assert_eq!(host.state().await, "hosting seat=- connected=false asking=false");

    // Someone else can now use the same invite.
    let other = app("basic", "Riya").await;
    let info = other.net.join(&inv, "Riya".into()).await.unwrap();
    assert_eq!(info.host_name, "Abhinav");
    assert_eq!(host.state().await, "hosting seat=Riya connected=true asking=false");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bad_old_and_forged_invites() {
    let host = app("bad", "Abhinav").await;
    let guest = app("bad", "Meera").await;

    // Garbage and own invites never touch the network.
    let e = guest.net.join("123456", "Meera".into()).await.unwrap_err().to_string();
    assert!(e.contains("incomplete") || e.contains("Paste"), "{e}");
    let mine = host.net.host("Abhinav".into()).await.unwrap();
    let e = host.net.join(&mine, "Abhinav".into()).await.unwrap_err().to_string();
    assert!(e.contains("your own invite"), "{e}");
    // (joining your own invite is refused before leaving, so the room is still open)
    assert!(host.state().await.starts_with("hosting"));

    // Right computer, wrong secret: refused without bothering the host.
    let forged = invite::encode(invite::parse(&mine).unwrap().host, &invite::new_secret());
    let e = guest.net.join(&forged, "Meera".into()).await.unwrap_err().to_string();
    assert!(e.contains("doesn't work any more"), "{e}");
    assert_eq!(host.count("join-request"), 0);

    // The host closes and reopens the room: yesterday's invite stops working.
    let fresh = host.net.host("Abhinav".into()).await.unwrap();
    assert_ne!(fresh, mine);
    let e = guest.net.join(&mine, "Meera".into()).await.unwrap_err().to_string();
    assert!(e.contains("doesn't work any more"), "{e}");

    // Host not hosting at all.
    host.net.leave().await;
    let e = guest.net.join(&fresh, "Meera".into()).await.unwrap_err().to_string();
    assert!(e.contains("isn't hosting"), "{e}");
    assert_eq!(host.count("join-request"), 0);
    assert_eq!(guest.state().await, "idle");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn third_person_while_seat_taken() {
    let (host, _guest, inv) = joined_pair("third").await;
    let third = app("third", "Riya").await;
    let e = third.net.join(&inv, "Riya".into()).await.unwrap_err().to_string();
    assert!(e.contains("already watching"), "{e}");
    assert_eq!(host.count("join-request"), 1, "the host was never asked about Riya");
    assert_eq!(host.state().await, "hosting seat=Meera connected=true asking=false");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_people_ask_at_the_same_moment() {
    let host = app("race", "Abhinav").await;
    let a = app("race", "Meera").await;
    let b = app("race", "Riya").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();
    auto_answer(&host, true, false, Duration::from_secs(2));

    let (ra, rb) = tokio::join!(a.net.join(&inv, "Meera".into()), b.net.join(&inv, "Riya".into()));
    let oks = [ra.is_ok(), rb.is_ok()];
    println!("Meera: {:?}\nRiya: {:?}", ra.as_ref().map(|_| ()), rb.as_ref().map(|_| ()));
    assert_eq!(oks.iter().filter(|x| **x).count(), 1, "exactly one gets in");
    let loser = if ra.is_ok() { rb.unwrap_err() } else { ra.unwrap_err() }.to_string();
    assert!(loser.contains("answering someone else") || loser.contains("already watching"), "{loser}");
    assert_eq!(host.count("join-request"), 1, "one prompt at a time");
    assert!(host.state().await.contains("connected=true asking=false"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn guest_cancels_while_host_is_deciding() {
    let host = app("cancel", "Abhinav").await;
    let guest = app("cancel", "Meera").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();

    let g = guest.net.clone();
    let inv2 = inv.clone();
    let join = tokio::spawn(async move { g.join(&inv2, "Meera".into()).await });
    host.wait("join-request", LONG).await;

    // Meera closes the "Waiting for the host" window.
    let t = Instant::now();
    guest.net.leave().await;
    let res = join.await.unwrap();
    assert!(res.unwrap_err().to_string().contains("Cancelled"));
    // The host's prompt goes away by itself and the room is free again.
    host.wait_any("join-request-closed", |_| true, SHORT).await;
    println!("host's prompt closed {:?} after the guest cancelled", t.elapsed());
    assert_eq!(host.state().await, "hosting seat=- connected=false asking=false");
    assert_eq!(guest.state().await, "idle");
    // A late "Let them in" from the host does nothing.
    host.net.answer_join(true, false);

    // She can try again straight away.
    auto_answer(&host, true, false, Duration::ZERO);
    guest.net.join(&inv, "Meera".into()).await.unwrap();
    assert_eq!(host.state().await, "hosting seat=Meera connected=true asking=false");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_says_no_or_closes_the_room_while_asked() {
    let host = app("decline", "Abhinav").await;
    let guest = app("decline", "Meera").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();

    let net = host.net.clone();
    let log = host.log.clone();
    tokio::spawn(async move {
        while !log.lock().unwrap().iter().any(|(e, _)| e == "join-request") {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        net.answer_join(false, false);
    });
    let e = guest.net.join(&inv, "Meera".into()).await.unwrap_err().to_string();
    assert!(e.contains("didn't let you in"), "{e}");

    // Second try: the host ends the room while the prompt is up.
    let g = guest.net.clone();
    let inv2 = inv.clone();
    let join = tokio::spawn(async move { g.join(&inv2, "Meera".into()).await });
    host.wait_nth("join-request", 2, |_| true, LONG).await;
    host.net.leave().await;
    let e = join.await.unwrap().unwrap_err().to_string();
    assert!(e.contains("isn't hosting") || e.contains("didn't"), "{e}");
    assert_eq!(guest.state().await, "idle");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn double_clicks_on_join_and_host() {
    let host = app("dbl", "Abhinav").await;
    let guest = app("dbl", "Meera").await;

    // Host clicked twice: one room, and its invite works. (The answer below comes
    // after half a second, so keep-alive pings during the prompt are covered too.)
    let (h1, h2) = tokio::join!(host.net.host("Abhinav".into()), host.net.host("Abhinav".into()));
    println!("host 1: {:?}\nhost 2: {:?}", h1.as_ref().map(|_| ()), h2.as_ref().map(|_| ()));
    let invites: Vec<String> = [h1, h2].into_iter().filter_map(|r| r.ok()).collect();
    assert_eq!(invites.len(), 1, "one of the two clicks wins");
    let live = host.net.invite().await.unwrap();
    assert_eq!(invites[0], live);

    // Guest clicked Join twice.
    auto_answer(&host, true, false, Duration::from_millis(500));
    let (j1, j2) = tokio::join!(guest.net.join(&live, "Meera".into()), guest.net.join(&live, "Meera".into()));
    println!("join 1: {:?}\njoin 2: {:?}", j1.as_ref().map(|_| ()), j2.as_ref().map(|_| ()));
    assert_eq!([j1.is_ok(), j2.is_ok()].iter().filter(|x| **x).count(), 1);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(guest.state().await, "guest of Abhinav connected=true");
    assert_eq!(host.state().await, "hosting seat=Meera connected=true asking=false");
}

// ---------------------------------------------------------------------------- staying connected

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn broken_connection_comes_back_by_itself() {
    let (host, guest, _) = joined_pair("break").await;
    let prompts = host.count("join-request");

    let t = Instant::now();
    guest.net.debug_break_connection().await;
    guest.wait_any("connection", |v| v["state"] == "reconnecting", SHORT).await;
    guest.wait_any("connection", |v| v["state"] == "connected", LONG).await;
    println!("back in after {:?}", t.elapsed());
    host.wait_nth("peer", 2, |v| v["online"] == true, LONG).await;
    assert_eq!(host.count("join-request"), prompts, "no new prompt for a returning guest");
    assert_eq!(guest.state().await, "guest of Abhinav connected=true");
    assert_eq!(host.state().await, "hosting seat=Meera connected=true asking=false");

    // Sync messages flow again both ways.
    guest.net.send_sync(json!({ "type": "cmd", "action": "pause" })).await.unwrap();
    host.wait_any("sync", |v| v["action"] == "pause", SHORT).await;
    host.net.send_sync(json!({ "type": "state", "n": 1 })).await.unwrap();
    guest.wait_any("sync", |v| v["n"] == 1, SHORT).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn silent_network_is_noticed_and_recovered() {
    let (host, guest, _) = joined_pair("silent").await;
    let t = Instant::now();
    // The host's side stops sending and hears nothing: like Wi-Fi dropping out.
    host.net.debug_go_silent().await;
    let lost = host.wait_any("peer", |v| v["online"] == false, Duration::from_secs(15)).await;
    assert_eq!(lost["reconnecting"], true);
    guest.wait_any("connection", |v| v["state"] == "reconnecting", Duration::from_secs(15)).await;
    println!("both noticed within {:?}", t.elapsed());
    guest.wait_any("connection", |v| v["state"] == "connected", LONG).await;
    println!("recovered after {:?}", t.elapsed());
    assert_eq!(host.state().await, "hosting seat=Meera connected=true asking=false");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn seat_is_kept_while_the_guest_reconnects() {
    let (host, guest, inv) = joined_pair("seat").await;
    // Meera's network goes quiet; while she's away, Riya tries the same invite.
    guest.net.debug_go_silent().await;
    host.wait_any("peer", |v| v["online"] == false, Duration::from_secs(15)).await;
    let riya = app("seat", "Riya").await;
    let e = riya.net.join(&inv, "Riya".into()).await.unwrap_err().to_string();
    assert!(e.contains("already watching"), "{e}");
    // Meera comes back on her own.
    guest.wait_any("connection", |v| v["state"] == "connected", LONG).await;
    assert_eq!(host.state().await, "hosting seat=Meera connected=true asking=false");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_leaving_ends_the_session_for_the_guest() {
    let (host, guest, _) = joined_pair("hostleave").await;
    let t = Instant::now();
    host.net.leave().await;
    let ended = guest.wait_any("session-ended", |_| true, SHORT).await;
    println!("guest told after {:?}: {ended}", t.elapsed());
    assert!(ended["reason"].as_str().unwrap().contains("Abhinav ended the session"));
    assert_eq!(guest.state().await, "idle");
    assert_eq!(guest.count("connection"), 0, "no reconnecting after a proper goodbye");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_closes_room_while_guest_is_reconnecting() {
    let (host, guest, _) = joined_pair("closewhileaway").await;
    guest.net.debug_go_silent().await;
    guest.wait_any("connection", |v| v["state"] == "reconnecting", Duration::from_secs(15)).await;
    let t = Instant::now();
    host.net.leave().await;
    let ended = guest.wait_any("session-ended", |_| true, LONG).await;
    println!("guest told after {:?}: {ended}", t.elapsed());
    // Either the reconnect hit a host who isn't hosting, or it was still connecting.
    let r = ended["reason"].as_str().unwrap();
    assert!(r.contains("isn't hosting") || r.contains("ended the session") || r.contains("Lost the connection"), "{r}");
    assert_eq!(guest.state().await, "idle");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_computer_vanishes() {
    let (host, guest, _) = joined_pair("vanish").await;
    let t = Instant::now();
    // No goodbye, and the host can't be reached again (app killed, PC off).
    host.net.debug_crash().await;
    let ended = guest.wait_any("session-ended", |_| true, Duration::from_secs(120)).await;
    println!("guest gave up after {:?}: {ended}", t.elapsed());
    assert_eq!(guest.state().await, "idle");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rapid_sync_messages_arrive_in_order() {
    let (host, guest, _) = joined_pair("order").await;
    for i in 0..300 {
        guest.net.send_sync(json!({ "type": "cmd", "i": i })).await.unwrap();
    }
    for i in 0..300 {
        host.net.send_sync(json!({ "type": "state", "j": i })).await.unwrap();
    }
    host.wait_any("sync", |v| v["i"] == 299, LONG).await;
    guest.wait_any("sync", |v| v["j"] == 299, LONG).await;
    let got: Vec<i64> = host.log.lock().unwrap().iter().filter(|(e, _)| e == "sync").filter_map(|(_, v)| v["i"].as_i64()).collect();
    assert_eq!(got, (0..300).collect::<Vec<_>>(), "host got every guest message once, in order");
    let got: Vec<i64> = guest.log.lock().unwrap().iter().filter(|(e, _)| e == "sync").filter_map(|(_, v)| v["j"].as_i64()).collect();
    assert_eq!(got, (0..300).collect::<Vec<_>>());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remembered_guest_rejoins_without_invite() {
    let host = app("trust", "Abhinav").await;
    let guest = app("trust", "Meera").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();
    auto_answer(&host, true, true, Duration::ZERO);
    guest.net.join(&inv, "Meera".into()).await.unwrap();
    guest.net.leave().await;
    host.net.leave().await;

    host.net.host("Abhinav".into()).await.unwrap();
    let prompts = host.count("join-request");
    let host_id = host.net.id().to_string();
    guest.net.join_partner(&host_id, "Meera".into()).await.unwrap();
    assert_eq!(host.count("join-request"), prompts, "remembered people don't need a prompt");

    // A stranger without the new invite gets nowhere, and a remembered person who
    // isn't hosting says so.
    let stranger = app("trust", "Riya").await;
    let e = stranger.net.join(&inv, "Riya".into()).await.unwrap_err().to_string();
    assert!(e.contains("already watching") || e.contains("doesn't work any more"), "{e}");
    guest.net.leave().await;
    host.net.leave().await;
    let e = guest.net.join_partner(&host_id, "Meera".into()).await.unwrap_err().to_string();
    assert!(e.contains("isn't hosting"), "{e}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn downloads_refuse_bad_ids() {
    let (_host, guest, _) = joined_pair("ids").await;
    for bad in ["../../secret", "", &"z".repeat(64)] {
        assert!(guest.net.ensure_download(bad).await.is_err(), "{bad}");
    }
    // A well-formed id the host doesn't have.
    let e = guest.net.ensure_download(&"a".repeat(64)).await.unwrap_err().to_string();
    assert!(e.contains("doesn't have this video"), "{e}");
}
