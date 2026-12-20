//! Many-people and failure scenarios, run with real app cores talking over the
//! internet (iroh relays), the same way separate computers would:
//!   cargo test --test scenarios -- --nocapture --test-threads 6
//!
//! Each test starts its own set of "computers" (Net instances with their own data
//! folder and device key) and checks what everyone sees.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use hearth_lib::{
    invite,
    library::Library,
    net::{Net, MAX_PEOPLE},
    Emit,
};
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
        if ev != "voice" && ev != "download-progress" && ev != "partner-presence" && ev != "members" {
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

    /// Waits until this app's latest member list matches.
    async fn wait_members(&self, matches: impl Fn(&[Value]) -> bool, within: Duration) -> Vec<Value> {
        let t = Instant::now();
        loop {
            let last = self.log.lock().unwrap().iter().rev().find(|(e, _)| e == "members").map(|(_, v)| v["members"].as_array().cloned().unwrap_or_default());
            if let Some(list) = last {
                if matches(&list) {
                    return list;
                }
            }
            assert!(t.elapsed() < within, "[{}] waited {within:?} for the member list", self.name);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn state(&self) -> String {
        self.net.debug_state().await
    }

    fn id(&self) -> String {
        self.net.id().to_string()
    }
}

fn names(list: &[Value]) -> Vec<String> {
    list.iter().map(|m| m["name"].as_str().unwrap_or("").to_string()).collect()
}

/// The host answers every join prompt after `delay`, each by its own id.
fn auto_answer(host: &App, accept: bool, remember: bool, delay: Duration) {
    let net = host.net.clone();
    let log = host.log.clone();
    tokio::spawn(async move {
        let mut seen = 0;
        loop {
            let ids: Vec<u64> = log.lock().unwrap().iter().filter(|(e, _)| e == "join-request").filter_map(|(_, v)| v["id"].as_u64()).collect();
            for id in ids.iter().skip(seen).copied() {
                let net = net.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    net.answer_join(id, accept, remember);
                });
            }
            seen = ids.len();
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    });
}

const GUESTS: [&str; 6] = ["Meera", "Riya", "Kabir", "Anu", "Dev", "Tara"];

/// A host and `n` guests, all in the room.
async fn group(test: &str, n: usize) -> (App, Vec<App>, String) {
    let host = app(test, "Abhinav").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();
    auto_answer(&host, true, false, Duration::ZERO);
    let mut guests = vec![];
    for name in GUESTS.iter().take(n) {
        let g = app(test, name).await;
        let info = g.net.join(&inv, name.to_string()).await.unwrap();
        assert_eq!(info.host_name, "Abhinav");
        guests.push(g);
    }
    host.wait_members(|l| l.len() == n + 1 && l.iter().all(|m| m["online"] == true), SHORT).await;
    (host, guests, inv)
}

async fn joined_pair(test: &str) -> (App, App, String) {
    let (host, mut guests, inv) = group(test, 1).await;
    (host, guests.remove(0), inv)
}

const SHORT: Duration = Duration::from_secs(5);
const LONG: Duration = Duration::from_secs(30);

// ---------------------------------------------------------------------------- joining

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invite_join_leave_and_next_guest() {
    let (host, guest, inv) = joined_pair("basic").await;
    assert_eq!(host.state().await, "hosting guests=[Meera] connected=1 asking=0");
    assert_eq!(guest.state().await, "guest of Abhinav connected=true");
    let list = guest.wait_members(|l| l.len() == 2, SHORT).await;
    assert_eq!(names(&list), ["Abhinav", "Meera"]);
    assert_eq!(list[0]["host"], true);

    // Guest leaves: the host sees them go (not "reconnecting") and the seat frees up.
    guest.net.leave().await;
    let gone = host.wait_any("peer", |v| v["online"] == false, SHORT).await;
    assert_eq!(gone["reconnecting"], false);
    assert_eq!(host.state().await, "hosting guests=[] connected=0 asking=0");

    // Someone else can use the same invite.
    let other = app("basic", "Riya").await;
    other.net.join(&inv, "Riya".into()).await.unwrap();
    assert_eq!(host.state().await, "hosting guests=[Riya] connected=1 asking=0");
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

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn full_room_and_everyone_sees_everyone() {
    let (host, guests, inv) = group("full", MAX_PEOPLE - 1).await;
    assert_eq!(host.state().await, "hosting guests=[Meera,Riya,Kabir,Anu] connected=4 asking=0");
    // Every guest has the same list, host first, in joining order.
    for g in &guests {
        let list = g.wait_members(|l| l.len() == MAX_PEOPLE, SHORT).await;
        assert_eq!(names(&list), ["Abhinav", "Meera", "Riya", "Kabir", "Anu"]);
    }

    // A sixth person is told the room is full, and the host is never asked.
    let prompts = host.count("join-request");
    let dev = app("full", "Dev").await;
    let e = dev.net.join(&inv, "Dev".into()).await.unwrap_err().to_string();
    assert!(e.contains("room is full"), "{e}");
    assert_eq!(host.count("join-request"), prompts);

    // Riya leaves: everyone's list updates, and Dev fits now.
    guests[1].net.leave().await;
    for g in [&guests[0], &guests[2], &guests[3]] {
        let list = g.wait_members(|l| l.len() == MAX_PEOPLE - 1, SHORT).await;
        assert!(!names(&list).contains(&"Riya".to_string()));
    }
    dev.net.join(&inv, "Dev".into()).await.unwrap();
    let list = guests[0].wait_members(|l| l.len() == MAX_PEOPLE, SHORT).await;
    // Dev takes the free place (Riya's voice slot), so the list is still in seat order.
    assert_eq!(names(&list), ["Abhinav", "Meera", "Dev", "Kabir", "Anu"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn many_people_ask_at_the_same_moment() {
    let host = app("rush", "Abhinav").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();
    let mut apps = vec![];
    for name in GUESTS.iter().take(4) {
        apps.push(app("rush", name).await);
    }
    // The host takes a couple of seconds over each prompt; nobody is turned away.
    auto_answer(&host, true, false, Duration::from_secs(2));
    let results = futures_util::future::join_all(apps.iter().map(|a| a.net.join(&inv, a.name.to_string()))).await;
    for (a, r) in apps.iter().zip(&results) {
        assert!(r.is_ok(), "{} : {:?}", a.name, r.as_ref().err());
    }
    assert_eq!(host.count("join-request"), 4, "one prompt per person");
    assert_eq!(host.count("join-request-closed"), 4);
    assert!(host.state().await.ends_with("connected=4 asking=0"), "{}", host.state().await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn room_fills_up_while_two_people_wait() {
    let (host, _guests, inv) = group("fills", MAX_PEOPLE - 2).await;
    let a = app("fills", "Dev").await;
    let b = app("fills", "Tara").await;
    // Both ask for the last place; the host lets both in a second later.
    auto_answer(&host, true, false, Duration::from_secs(1));
    let (ra, rb) = tokio::join!(a.net.join(&inv, "Dev".into()), b.net.join(&inv, "Tara".into()));
    println!("Dev: {:?}\nTara: {:?}", ra.as_ref().map(|_| ()), rb.as_ref().map(|_| ()));
    assert_eq!([ra.is_ok(), rb.is_ok()].iter().filter(|x| **x).count(), 1, "exactly one gets the last place");
    let loser = if ra.is_ok() { rb.unwrap_err() } else { ra.unwrap_err() }.to_string();
    assert!(loser.contains("filled up") || loser.contains("room is full"), "{loser}");
    assert!(host.state().await.contains(&format!("connected={} asking=0", MAX_PEOPLE - 1)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn guest_cancels_while_host_is_deciding() {
    let host = app("cancel", "Abhinav").await;
    let guest = app("cancel", "Meera").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();

    let g = guest.net.clone();
    let inv2 = inv.clone();
    let join = tokio::spawn(async move { g.join(&inv2, "Meera".into()).await });
    let asked = host.wait("join-request", LONG).await;

    // Meera closes the "Waiting for the host" window.
    let t = Instant::now();
    guest.net.leave().await;
    let res = join.await.unwrap();
    assert!(res.unwrap_err().to_string().contains("Cancelled"));
    // The host's prompt goes away by itself.
    let closed = host.wait_any("join-request-closed", |_| true, SHORT).await;
    assert_eq!(closed["id"], asked["id"]);
    println!("host's prompt closed {:?} after the guest cancelled", t.elapsed());
    assert_eq!(host.state().await, "hosting guests=[] connected=0 asking=0");
    assert_eq!(guest.state().await, "idle");
    // A late "Let them in" from the host does nothing.
    host.net.answer_join(asked["id"].as_u64().unwrap(), true, false);

    // She can try again straight away.
    auto_answer(&host, true, false, Duration::ZERO);
    guest.net.join(&inv, "Meera".into()).await.unwrap();
    assert_eq!(host.state().await, "hosting guests=[Meera] connected=1 asking=0");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_says_no_or_closes_the_room_while_asked() {
    let host = app("decline", "Abhinav").await;
    let guest = app("decline", "Meera").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();

    let net = host.net.clone();
    let log = host.log.clone();
    tokio::spawn(async move {
        loop {
            let id = log.lock().unwrap().iter().find(|(e, _)| e == "join-request").and_then(|(_, v)| v["id"].as_u64());
            if let Some(id) = id {
                net.answer_join(id, false, false);
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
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

    // Guest clicked Join twice: one seat, not two.
    auto_answer(&host, true, false, Duration::from_millis(500));
    let (j1, j2) = tokio::join!(guest.net.join(&live, "Meera".into()), guest.net.join(&live, "Meera".into()));
    println!("join 1: {:?}\njoin 2: {:?}", j1.as_ref().map(|_| ()), j2.as_ref().map(|_| ()));
    assert_eq!([j1.is_ok(), j2.is_ok()].iter().filter(|x| **x).count(), 1);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(guest.state().await, "guest of Abhinav connected=true");
    assert_eq!(host.state().await, "hosting guests=[Meera] connected=1 asking=0");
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
    assert_eq!(host.state().await, "hosting guests=[Meera] connected=1 asking=0");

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
    assert_eq!(host.state().await, "hosting guests=[Meera] connected=1 asking=0");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn one_guest_drops_the_others_carry_on() {
    let (host, guests, _) = group("onedrops", 3).await;
    let (meera, riya, kabir) = (&guests[0], &guests[1], &guests[2]);
    // Riya's network goes quiet.
    riya.net.debug_go_silent().await;
    host.wait_any("peer", |v| v["online"] == false && v["name"] == "Riya", Duration::from_secs(15)).await;
    // Everyone sees her as reconnecting, still in the room.
    for g in [meera, kabir] {
        let list = g.wait_members(|l| l.iter().any(|m| m["name"] == "Riya" && m["reconnecting"] == true), SHORT).await;
        assert_eq!(list.len(), 4);
    }
    // Meera and Kabir never lost anything.
    assert_eq!(meera.count("connection"), 0);
    assert_eq!(kabir.count("connection"), 0);
    host.net.send_sync(json!({ "type": "state", "while_away": true })).await.unwrap();
    meera.wait_any("sync", |v| v["while_away"] == true, SHORT).await;
    kabir.wait_any("sync", |v| v["while_away"] == true, SHORT).await;
    // Riya is back by herself, in her old place.
    riya.wait_any("connection", |v| v["state"] == "connected", LONG).await;
    let list = meera.wait_members(|l| l.iter().all(|m| m["online"] == true) && l.len() == 4, SHORT).await;
    assert_eq!(names(&list), ["Abhinav", "Meera", "Riya", "Kabir"]);
    assert_eq!(host.state().await, "hosting guests=[Meera,Riya,Kabir] connected=3 asking=0");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn seat_is_kept_while_the_guest_reconnects() {
    let (host, guests, inv) = group("seat", MAX_PEOPLE - 1).await;
    // Meera's network goes quiet; while she's away, Dev tries the same invite.
    guests[0].net.debug_go_silent().await;
    host.wait_any("peer", |v| v["online"] == false, Duration::from_secs(15)).await;
    let dev = app("seat", "Dev").await;
    let e = dev.net.join(&inv, "Dev".into()).await.unwrap_err().to_string();
    assert!(e.contains("room is full"), "her place is kept: {e}");
    // Meera comes back on her own.
    guests[0].wait_any("connection", |v| v["state"] == "connected", LONG).await;
    assert_eq!(host.state().await, "hosting guests=[Meera,Riya,Kabir,Anu] connected=4 asking=0");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn guest_who_never_returns_frees_the_place() {
    let (host, guests, inv) = group("neverback", 2).await;
    let t = Instant::now();
    // Riya's app dies: no goodbye, never comes back.
    guests[1].net.debug_crash().await;
    host.wait_any("peer", |v| v["name"] == "Riya" && v["reconnecting"] == true, Duration::from_secs(15)).await;
    // After the kept-seat time she's gone from everyone's list.
    let list = guests[0].wait_members(|l| l.len() == 2, Duration::from_secs(120)).await;
    println!("Riya's place given up after {:?}", t.elapsed());
    assert_eq!(names(&list), ["Abhinav", "Meera"]);
    let gone = host.wait_any("peer", |v| v["name"] == "Riya" && v["online"] == false && v["reconnecting"] == false, SHORT).await;
    assert_eq!(gone["name"], "Riya");
    // And her place can be taken.
    let dev = app("neverback", "Dev").await;
    dev.net.join(&inv, "Dev".into()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn host_leaving_ends_the_session_for_everyone() {
    let (host, guests, _) = group("hostleave", 3).await;
    let t = Instant::now();
    host.net.leave().await;
    for g in &guests {
        let ended = g.wait_any("session-ended", |_| true, SHORT).await;
        println!("{} told after {:?}: {ended}", g.name, t.elapsed());
        assert!(ended["reason"].as_str().unwrap().contains("Abhinav ended the session"));
        assert_eq!(g.state().await, "idle");
        assert_eq!(g.count("connection"), 0, "no reconnecting after a proper goodbye");
    }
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
    let (host, guests, _) = group("vanish", 2).await;
    let t = Instant::now();
    // No goodbye, and the host can't be reached again (app killed, PC off).
    host.net.debug_crash().await;
    for g in &guests {
        let ended = g.wait_any("session-ended", |_| true, Duration::from_secs(120)).await;
        println!("{} gave up after {:?}: {ended}", g.name, t.elapsed());
        assert_eq!(g.state().await, "idle");
    }
}

// ---------------------------------------------------------------------------- messages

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

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn messages_and_voice_reach_the_right_people() {
    let (host, guests, _) = group("relay", 3).await;
    let (meera, riya, kabir) = (&guests[0], &guests[1], &guests[2]);
    for g in &guests {
        g.wait_members(|l| l.len() == 4, SHORT).await;
    }

    // The host's state goes to everyone, marked as the host's.
    host.net.send_sync(json!({ "type": "state", "k": 1 })).await.unwrap();
    for g in &guests {
        let m = g.wait_any("sync", |v| v["k"] == 1, SHORT).await;
        assert_eq!(m["from"], host.id());
    }
    // A reply meant for one guest reaches only them.
    host.net.send_sync(json!({ "type": "pong", "to": riya.id(), "k": 2 })).await.unwrap();
    riya.wait_any("sync", |v| v["k"] == 2, SHORT).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!meera.log.lock().unwrap().iter().any(|(_, v)| v["k"] == 2));
    assert!(!kabir.log.lock().unwrap().iter().any(|(_, v)| v["k"] == 2));

    // A guest's command reaches the host only, marked with who sent it; a guest can't
    // pretend to be someone else.
    meera.net.send_sync(json!({ "type": "cmd", "action": "pause", "from": riya.id() })).await.unwrap();
    let m = host.wait_any("sync", |v| v["action"] == "pause", SHORT).await;
    assert_eq!(m["from"], meera.id());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!riya.log.lock().unwrap().iter().any(|(_, v)| v["action"] == "pause"));

    // Mic on/off goes to everyone else.
    kabir.net.send_sync(json!({ "type": "voice", "micOn": true })).await.unwrap();
    host.wait_any("sync", |v| v["type"] == "voice" && v["from"] == kabir.id(), SHORT).await;
    meera.wait_any("sync", |v| v["type"] == "voice" && v["from"] == kabir.id(), SHORT).await;
    riya.wait_any("sync", |v| v["type"] == "voice" && v["from"] == kabir.id(), SHORT).await;
    assert!(!kabir.log.lock().unwrap().iter().any(|(e, v)| e == "sync" && v["type"] == "voice"), "not echoed back");

    // Voice frames: everyone hears everyone else, and knows who's talking.
    let frame = |n: u8| vec![0, n, 0xAA, 0xBB, 0xCC];
    for _ in 0..20 {
        meera.net.send_voice(frame(1)).await;
        host.net.send_voice(frame(2)).await;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let heard = |a: &App, from: &str, n: u8| {
        a.log.lock().unwrap().iter().filter(|(e, v)| e == "voice" && v["from"] == from && v["frame"] == json!(frame(n))).count()
    };
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(heard(&host, &meera.id(), 1) > 10, "the host hears Meera");
    for g in [riya, kabir] {
        assert!(heard(g, &meera.id(), 1) > 10, "{} hears Meera", g.name);
        assert!(heard(g, &host.id(), 2) > 10, "{} hears the host", g.name);
    }
    assert!(heard(meera, &host.id(), 2) > 10, "Meera hears the host");
    assert_eq!(heard(meera, &meera.id(), 1), 0, "nobody hears themselves");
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

    // A stranger with the old room's invite gets nowhere, and a remembered person
    // who isn't hosting says so.
    let stranger = app("trust", "Riya").await;
    let e = stranger.net.join(&inv, "Riya".into()).await.unwrap_err().to_string();
    assert!(e.contains("doesn't work any more"), "{e}");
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

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn renames_and_avatars_reach_everyone() {
    // Meera picked a cat before joining: everyone sees it from the start.
    let host = app("profile", "Abhinav").await;
    let inv = host.net.host("Abhinav".into()).await.unwrap();
    auto_answer(&host, true, false, Duration::ZERO);
    let meera = app("profile", "Meera").await;
    meera.net.set_avatar("cats:m33ra");
    meera.net.join(&inv, "Meera".into()).await.unwrap();
    let riya = app("profile", "Riya").await;
    riya.net.join(&inv, "Riya".into()).await.unwrap();
    let avatar_of = |list: &[Value], name: &str| {
        list.iter().find(|m| m["name"] == name).map(|m| m["avatar"].as_str().unwrap_or("").to_string())
    };
    for a in [&host, &meera, &riya] {
        a.wait_members(|l| l.len() == 3 && avatar_of(l, "Meera").as_deref() == Some("cats:m33ra"), SHORT).await;
    }

    // Riya renames herself and picks a dog, in the middle of the session.
    riya.net.set_name("Riya S".into());
    riya.net.set_avatar("dogs:r1");
    riya.net.profile_changed().await;
    for a in [&host, &meera, &riya] {
        a.wait_members(|l| avatar_of(l, "Riya S").as_deref() == Some("dogs:r1") && !names(l).contains(&"Riya".to_string()), SHORT)
            .await;
    }

    // The host does the same.
    host.net.set_name("Abhi".into());
    host.net.set_avatar("bears:a1");
    host.net.profile_changed().await;
    for a in [&host, &meera, &riya] {
        a.wait_members(|l| l[0]["name"] == "Abhi" && l[0]["avatar"] == "bears:a1", SHORT).await;
    }
    assert!(host.state().await.contains("Riya S"));

    // Junk from a modified app never reaches anyone: it becomes the plain letter.
    meera.net.set_avatar("<svg onload=x>:1");
    meera.net.profile_changed().await;
    for a in [&host, &riya] {
        a.wait_members(|l| avatar_of(l, "Meera").as_deref() == Some(""), SHORT).await;
    }

    // A new name survives a reconnect (the hello carries the current one).
    riya.net.debug_break_connection().await;
    riya.wait_any("connection", |v| v["state"] == "connected", LONG).await;
    host.wait_members(|l| l.len() == 3 && l.iter().all(|m| m["online"] == true), LONG).await;
    let list = host.wait_members(|l| avatar_of(l, "Riya S").is_some(), SHORT).await;
    assert_eq!(avatar_of(&list, "Riya S").as_deref(), Some("dogs:r1"));
}

// ---------------------------------------------------------------------------- voice

/// Keeps sending voice frames tagged `tag` from `from` until `to` plays one, or fails.
async fn voice_gets_through(from: &App, to: &App, tag: u8, within: Duration) {
    let t = Instant::now();
    let heard = |log: &Log| log.lock().unwrap().iter().any(|(e, v)| e == "voice" && v["frame"][0] == tag);
    while !heard(&to.log) {
        assert!(t.elapsed() < within, "[{}] never heard {}'s voice (tag {tag})", to.name, from.name);
        from.net.send_voice(vec![tag; 40]).await;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    println!("{} heard {} after {:?}", to.name, from.name, t.elapsed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn voice_works_again_after_a_broken_connection() {
    let (host, guest, _) = joined_pair("voicebreak").await;
    voice_gets_through(&guest, &host, 1, SHORT).await;
    voice_gets_through(&host, &guest, 2, SHORT).await;
    guest.net.debug_break_connection().await;
    guest.wait_any("connection", |v| v["state"] == "reconnecting", SHORT).await;
    guest.wait_any("connection", |v| v["state"] == "connected", LONG).await;
    voice_gets_through(&guest, &host, 3, SHORT).await;
    voice_gets_through(&host, &guest, 4, SHORT).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn voice_works_again_after_the_network_goes_quiet() {
    let (host, guest, _) = joined_pair("voicesilent").await;
    voice_gets_through(&guest, &host, 1, SHORT).await;
    guest.net.debug_go_silent().await;
    guest.wait_any("connection", |v| v["state"] == "reconnecting", Duration::from_secs(15)).await;
    guest.wait_any("connection", |v| v["state"] == "connected", LONG).await;
    voice_gets_through(&guest, &host, 3, SHORT).await;
    voice_gets_through(&host, &guest, 4, SHORT).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn voice_works_after_leaving_and_joining_again() {
    let (host, guest, inv) = joined_pair("voicerejoin").await;
    voice_gets_through(&guest, &host, 1, SHORT).await;
    for round in 0..3u8 {
        guest.net.leave().await;
        host.wait_members(|l| l.len() == 1, SHORT).await;
        guest.net.join(&inv, "Meera".into()).await.unwrap();
        host.wait_members(|l| l.len() == 2 && l.iter().all(|m| m["online"] == true), SHORT).await;
        voice_gets_through(&guest, &host, 10 + round, SHORT).await;
        voice_gets_through(&host, &guest, 20 + round, SHORT).await;
    }
}
