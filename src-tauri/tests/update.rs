//! The updater against a local test server: what it finds, and every way the
//! download can be paused, cancelled, cut off or tampered with. The last tests run
//! it the way the app does: on its own, with nobody pressing anything.
//!
//!   cargo test --test update

use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use hearth_lib::update::{signed_message, Config, Install, Manifest, Phase, Updater};
use ed25519_dalek::{Signer, SigningKey as SecretKey};

fn new_key() -> SecretKey {
    SecretKey::from_bytes(&rand::random())
}
use serde_json::Value;
use sha2::{Digest, Sha256};

const SIZE: usize = 3 * 1024 * 1024 + 4321;

struct Server {
    file: Vec<u8>,
    manifest: Mutex<Option<String>>,
    /// Range header of every download request.
    ranges: Mutex<Vec<Option<String>>>,
    /// Pause between 32 KiB pieces.
    delay_ms: AtomicU64,
    /// Cut the connection after this many bytes of a response (0 = never). Once.
    cut_after: AtomicU64,
    /// Flip one byte in the middle.
    corrupt: AtomicBool,
    /// Answer every request with the whole file.
    no_ranges: AtomicBool,
}

async fn manifest(State(s): State<Arc<Server>>) -> Response {
    match s.manifest.lock().unwrap().clone() {
        Some(m) => ([(header::CONTENT_TYPE, "application/json")], m).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn file(State(s): State<Arc<Server>>, headers: HeaderMap) -> Response {
    let range = headers.get(header::RANGE).map(|v| v.to_str().unwrap().to_string());
    s.ranges.lock().unwrap().push(range.clone());
    let mut data = s.file.clone();
    if s.corrupt.load(Ordering::SeqCst) {
        data[SIZE / 2] ^= 0xff;
    }
    let start = match (&range, s.no_ranges.load(Ordering::SeqCst)) {
        (Some(r), false) => r.trim_start_matches("bytes=").trim_end_matches('-').parse::<usize>().unwrap(),
        _ => 0,
    };
    let body = data[start..].to_vec();
    let total = body.len();
    let delay = s.delay_ms.load(Ordering::SeqCst);
    let cut = s.cut_after.swap(0, Ordering::SeqCst) as usize;
    let stream = async_stream(body, delay, cut);
    let mut res = Response::new(Body::from_stream(stream));
    res.headers_mut().insert(header::CONTENT_LENGTH, total.into());
    if start > 0 {
        *res.status_mut() = StatusCode::PARTIAL_CONTENT;
        res.headers_mut().insert(
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{SIZE}", SIZE - 1).parse().unwrap(),
        );
    }
    res
}

fn async_stream(
    body: Vec<u8>,
    delay_ms: u64,
    cut: usize,
) -> impl futures_util::Stream<Item = Result<Vec<u8>, std::io::Error>> {
    futures_util::stream::unfold((body, 0usize), move |(body, sent)| async move {
        if sent >= body.len() {
            return None;
        }
        if cut > 0 && sent >= cut {
            return Some((Err(std::io::Error::other("cut")), (body, usize::MAX)));
        }
        if delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        let end = (sent + 32 * 1024).min(body.len());
        let piece = body[sent..end].to_vec();
        Some((Ok(piece), (body, end)))
    })
}

async fn serve_on(s: Arc<Server>, addr: SocketAddr) -> SocketAddr {
    let app = Router::new()
        .route("/latest.json", get(manifest))
        .route("/setup.exe", get(file))
        .route("/go", get(|| async { (StatusCode::FOUND, [(header::LOCATION, "/setup.exe")]) }))
        .with_state(s);
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    addr
}

fn server() -> Arc<Server> {
    let file: Vec<u8> = (0..SIZE).map(|i| (i * 31 % 251) as u8).collect();
    Arc::new(Server {
        file,
        manifest: Mutex::new(None),
        ranges: Mutex::new(vec![]),
        delay_ms: AtomicU64::new(0),
        cut_after: AtomicU64::new(0),
        corrupt: AtomicBool::new(false),
        no_ranges: AtomicBool::new(false),
    })
}

fn sign(key: &SecretKey, version: &str, url: String, file: &[u8]) -> String {
    let sha = data_encoding::HEXLOWER.encode(&Sha256::digest(file));
    let notes = "Group rooms for up to 5 people.";
    let sig = key.sign(&signed_message(version, file.len() as u64, &sha, notes));
    serde_json::to_string(&Manifest {
        version: version.into(),
        notes: notes.into(),
        url,
        size: file.len() as u64,
        sha256: sha,
        signature: data_encoding::HEXLOWER.encode(&sig.to_bytes()),
        platforms: Default::default(),
    })
    .unwrap()
}

struct Rig {
    up: Arc<Updater>,
    server: Arc<Server>,
    key: SecretKey,
    addr: SocketAddr,
    dir: PathBuf,
    installed: Arc<Mutex<Option<PathBuf>>>,
    events: Arc<Mutex<Vec<Value>>>,
}

fn temp_dir(test: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("hearth-update-{test}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn rig(test: &str, manifest_version: Option<&str>) -> Rig {
    let server = server();
    let addr = serve_on(server.clone(), "127.0.0.1:0".parse().unwrap()).await;
    rig_with(test, server, addr, manifest_version).await
}

async fn rig_with(test: &str, server: Arc<Server>, addr: SocketAddr, manifest_version: Option<&str>) -> Rig {
    rig_tweaked(test, server, addr, manifest_version, |_| {}).await
}

async fn rig_tweaked(test: &str, server: Arc<Server>, addr: SocketAddr, manifest_version: Option<&str>, tweak: impl FnOnce(&mut Config)) -> Rig {
    let key = new_key();
    if let Some(v) = manifest_version {
        *server.manifest.lock().unwrap() = Some(sign(&key, v, format!("http://{addr}/go"), &server.file));
    }
    let dir = temp_dir(test);
    let installed = Arc::new(Mutex::new(None));
    let i2 = installed.clone();
    let install: Install = Arc::new(move |p: &std::path::Path| {
        *i2.lock().unwrap() = Some(p.to_path_buf());
        Ok(())
    });
    let mut cfg = Config::new(semver::Version::parse("0.2.0").unwrap(), dir.join("updates"), install);
    cfg.manifest_url = format!("http://{addr}/latest.json");
    cfg.public_key = key.verifying_key();
    tweak(&mut cfg);
    let events = Arc::new(Mutex::new(vec![]));
    let e2 = events.clone();
    let emit: hearth_lib::Emit = Arc::new(move |name, v| {
        if name == "update" {
            e2.lock().unwrap().push(v);
        }
    });
    let up = Updater::new(cfg, emit).unwrap();
    Rig { up, server, key, addr, dir, installed, events }
}

async fn wait_for(what: &str, secs: u64, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !ok() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

impl Rig {
    fn phase(&self) -> Phase {
        self.up.status().phase
    }
    fn part(&self) -> PathBuf {
        self.dir.join("updates").join("Hearth_0.3.0_x64-setup.exe.part")
    }
    async fn installed_ok(&self) {
        let inst = self.installed.clone();
        wait_for("the installer to start", 30, || inst.lock().unwrap().is_some()).await;
        let path = self.installed.lock().unwrap().clone().unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), self.server.file, "installer differs from the release");
        assert!(path.ends_with("Hearth_0.3.0_x64-setup.exe"));
        assert!(!self.part().exists());
        assert_eq!(self.phase(), Phase::Installing);
    }
}

#[tokio::test]
async fn no_release_yet_means_up_to_date() {
    let r = rig("none", None).await;
    assert_eq!(r.up.status().phase, Phase::Checking);
    assert_eq!(r.up.check().await, Phase::Current);
}

#[tokio::test]
async fn same_or_older_versions_are_ignored() {
    for v in ["0.2.0", "0.1.9", "0.2.0-beta.1"] {
        let r = rig("older", Some(v)).await;
        assert_eq!(r.up.check().await, Phase::Current, "{v}");
    }
    let r = rig("newer", Some("0.10.0")).await;
    assert_eq!(r.up.check().await, Phase::Available);
    assert_eq!(r.up.status().version.as_deref(), Some("0.10.0"));
}

#[tokio::test]
async fn forged_or_altered_manifests_are_refused() {
    let r = rig("forged", None).await;
    let other = new_key();
    let url = format!("http://{}/go", r.addr);
    // Signed by someone else.
    *r.server.manifest.lock().unwrap() = Some(sign(&other, "9.9.9", url.clone(), &r.server.file));
    assert_eq!(r.up.check().await, Phase::Current);
    // Real signature, but the version (or hash) was changed afterwards.
    let mut m: Manifest = serde_json::from_str(&sign(&r.key, "0.3.0", url.clone(), &r.server.file)).unwrap();
    m.version = "9.9.9".into();
    *r.server.manifest.lock().unwrap() = Some(serde_json::to_string(&m).unwrap());
    assert_eq!(r.up.check().await, Phase::Current);
    let mut m: Manifest = serde_json::from_str(&sign(&r.key, "0.3.0", url, &r.server.file)).unwrap();
    m.sha256 = "00".repeat(32);
    *r.server.manifest.lock().unwrap() = Some(serde_json::to_string(&m).unwrap());
    assert_eq!(r.up.check().await, Phase::Current);
    // Not JSON at all.
    *r.server.manifest.lock().unwrap() = Some("<html>".into());
    assert_eq!(r.up.check().await, Phase::Current);
}

#[tokio::test]
async fn offline_then_back_online() {
    // A port nothing listens on yet.
    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = probe.local_addr().unwrap();
    drop(probe);
    let server = server();
    let r = rig_with("offline", server.clone(), addr, Some("0.3.0")).await;
    assert_eq!(r.up.check().await, Phase::Offline);
    assert_eq!(r.up.check().await, Phase::Offline);
    serve_on(server, addr).await;
    assert_eq!(r.up.check().await, Phase::Available);
}

#[tokio::test]
async fn downloads_verifies_and_installs() {
    let r = rig("full", Some("0.3.0")).await;
    assert_eq!(r.up.check().await, Phase::Available);
    r.up.download();
    r.installed_ok().await;
    // Progress went up, never down, and ended at the full size.
    let ev = r.events.lock().unwrap().clone();
    let downloaded: Vec<u64> = ev
        .iter()
        .filter(|e| e["phase"] == "downloading")
        .map(|e| e["downloaded"].as_u64().unwrap())
        .collect();
    assert!(downloaded.windows(2).all(|w| w[0] <= w[1]), "{downloaded:?}");
    let phases: Vec<String> = ev.iter().map(|e| e["phase"].as_str().unwrap().to_string()).collect();
    let pos = |p: &str| phases.iter().position(|x| x == p).unwrap();
    assert!(pos("available") < pos("downloading") && pos("downloading") < pos("verifying") && pos("verifying") < pos("installing"));
    assert_eq!(r.up.status().total, SIZE as u64);
}

#[tokio::test]
async fn pause_and_resume_carry_on_from_where_it_stopped() {
    let r = rig("pause", Some("0.3.0")).await;
    r.server.delay_ms.store(15, Ordering::SeqCst);
    r.up.check().await;
    r.up.download();
    let up = r.up.clone();
    wait_for("a third downloaded", 30, || up.status().downloaded > SIZE as u64 / 3).await;
    r.up.pause();
    wait_for("paused", 10, || up.status().phase == Phase::Paused).await;
    let at = r.up.status().downloaded;
    assert_eq!(std::fs::metadata(r.part()).unwrap().len(), at);
    assert!(r.up.status().error.is_none());
    // Nothing more arrives while paused.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(std::fs::metadata(r.part()).unwrap().len(), at);

    // Pause and resume quickly, twice: still one clean file.
    r.server.delay_ms.store(2, Ordering::SeqCst);
    r.up.download();
    wait_for("downloading again", 10, || up.status().phase == Phase::Downloading).await;
    r.up.pause();
    r.up.download();
    r.installed_ok().await;
    let ranges = r.server.ranges.lock().unwrap().clone();
    assert_eq!(ranges[0], None);
    assert_eq!(ranges[1], Some(format!("bytes={at}-")), "resume asked for the rest only");
}

#[tokio::test]
async fn cancel_throws_the_download_away() {
    let r = rig("cancel", Some("0.3.0")).await;
    r.server.delay_ms.store(15, Ordering::SeqCst);
    r.up.check().await;
    r.up.download();
    let up = r.up.clone();
    wait_for("some downloaded", 30, || up.status().downloaded > 200_000).await;
    r.up.cancel();
    wait_for("cancelled", 10, || up.status().phase == Phase::Available).await;
    assert_eq!(r.up.status().downloaded, 0);
    assert!(!r.part().exists());

    // Cancel while paused too.
    r.up.download();
    wait_for("some downloaded", 30, || up.status().downloaded > 200_000).await;
    r.up.pause();
    wait_for("paused", 10, || up.status().phase == Phase::Paused).await;
    r.up.cancel();
    assert_eq!(r.phase(), Phase::Available);
    assert!(!r.part().exists());

    // And it starts from zero afterwards.
    r.server.delay_ms.store(0, Ordering::SeqCst);
    r.up.download();
    r.installed_ok().await;
    assert!(r.server.ranges.lock().unwrap().last().unwrap().is_none());
    assert!(r.installed.lock().unwrap().is_some());
}

#[tokio::test]
async fn dropped_connection_pauses_and_picks_up_by_itself() {
    let r = rig("drop", Some("0.3.0")).await;
    r.server.cut_after.store(SIZE as u64 / 2, Ordering::SeqCst);
    r.up.check().await;
    r.up.download();
    let up = r.up.clone();
    wait_for("paused by the drop", 30, || up.status().phase == Phase::Paused).await;
    let st = r.up.status();
    assert!(st.error.is_some(), "the screen says why");
    assert!(st.downloaded > 0 && st.downloaded < SIZE as u64);
    // The background check (every 10 s in the app) resumes it.
    r.up.check().await;
    r.installed_ok().await;
    let ranges = r.server.ranges.lock().unwrap().clone();
    assert_eq!(ranges.len(), 2);
    assert!(ranges[1].is_some());
}

#[tokio::test]
async fn a_user_pause_is_not_resumed_by_itself() {
    let r = rig("userpause", Some("0.3.0")).await;
    r.server.delay_ms.store(15, Ordering::SeqCst);
    r.up.check().await;
    r.up.download();
    let up = r.up.clone();
    wait_for("some downloaded", 30, || up.status().downloaded > 200_000).await;
    r.up.pause();
    wait_for("paused", 10, || up.status().phase == Phase::Paused).await;
    r.up.check().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(r.phase(), Phase::Paused);
    assert_eq!(r.server.ranges.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn damaged_download_is_thrown_away_and_never_run() {
    let r = rig("damaged", Some("0.3.0")).await;
    r.server.corrupt.store(true, Ordering::SeqCst);
    r.up.check().await;
    r.up.download();
    let up = r.up.clone();
    wait_for("failed", 30, || up.status().phase == Phase::Failed).await;
    assert!(r.installed.lock().unwrap().is_none(), "a damaged installer must never run");
    assert!(r.up.status().error.is_some());
    assert!(std::fs::read_dir(r.dir.join("updates")).unwrap().next().is_none(), "nothing left behind");
    // Try again once the file is good.
    r.server.corrupt.store(false, Ordering::SeqCst);
    r.up.download();
    r.installed_ok().await;
}

#[tokio::test]
async fn server_that_ignores_ranges_starts_over_cleanly() {
    let r = rig("noranges", Some("0.3.0")).await;
    r.server.delay_ms.store(10, Ordering::SeqCst);
    r.up.check().await;
    r.up.download();
    let up = r.up.clone();
    wait_for("some downloaded", 30, || up.status().downloaded > 300_000).await;
    r.up.pause();
    wait_for("paused", 10, || up.status().phase == Phase::Paused).await;
    r.server.no_ranges.store(true, Ordering::SeqCst);
    r.server.delay_ms.store(0, Ordering::SeqCst);
    r.up.download();
    r.installed_ok().await;
}

#[tokio::test]
async fn a_part_file_from_last_time_is_picked_up() {
    let server = server();
    let addr = serve_on(server.clone(), "127.0.0.1:0".parse().unwrap()).await;
    // Hearth was closed half way through last time, and old installers are lying around.
    let dir = temp_dir("leftover");
    let updates = dir.join("updates");
    std::fs::create_dir_all(&updates).unwrap();
    std::fs::write(updates.join("Hearth_0.3.0_x64-setup.exe.part"), &server.file[..1_000_000]).unwrap();
    std::fs::write(updates.join("Hearth_0.1.0_x64-setup.exe"), b"old").unwrap();
    std::fs::write(updates.join("Hearth_0.2.0_x64-setup.exe"), b"this one").unwrap();
    let key = new_key();
    *server.manifest.lock().unwrap() = Some(sign(&key, "0.3.0", format!("http://{addr}/setup.exe"), &server.file));
    let installed = Arc::new(Mutex::new(None));
    let i2 = installed.clone();
    let mut cfg = Config::new(
        semver::Version::parse("0.2.0").unwrap(),
        updates.clone(),
        Arc::new(move |p: &std::path::Path| {
            *i2.lock().unwrap() = Some(p.to_path_buf());
            Ok(())
        }),
    );
    cfg.manifest_url = format!("http://{addr}/latest.json");
    cfg.public_key = key.verifying_key();
    let up = Updater::new(cfg, Arc::new(|_, _| {})).unwrap();
    assert!(!updates.join("Hearth_0.1.0_x64-setup.exe").exists(), "old installers are cleaned up");
    assert!(!updates.join("Hearth_0.2.0_x64-setup.exe").exists());
    assert_eq!(up.check().await, Phase::Paused, "shown as paused at 1 MB, not from zero");
    assert_eq!(up.status().downloaded, 1_000_000);
    server.ranges.lock().unwrap().clear();
    up.download();
    wait_for("installed", 30, || installed.lock().unwrap().is_some()).await;
    assert_eq!(server.ranges.lock().unwrap()[0], Some("bytes=1000000-".into()));
    let path = installed.lock().unwrap().clone().unwrap();
    assert_eq!(std::fs::read(path).unwrap(), server.file);
}

/// Like the app: automatic, first check after a short wait, in a room or not.
async fn auto_rig(test: &str, in_room: Arc<AtomicBool>) -> Rig {
    let server = server();
    let addr = serve_on(server.clone(), "127.0.0.1:0".parse().unwrap()).await;
    rig_tweaked(test, server, addr, Some("0.3.0"), move |cfg| {
        cfg.auto = true;
        cfg.first_check = Duration::from_millis(700);
        cfg.busy = Arc::new(move || in_room.load(Ordering::SeqCst));
    })
    .await
}

#[tokio::test]
async fn updates_by_itself_without_holding_up_the_start() {
    let r = auto_rig("auto", Arc::new(AtomicBool::new(false))).await;
    tokio::spawn(r.up.clone().run());
    // Opening Hearth doesn't wait on the check: nothing is asked for at first.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(r.phase(), Phase::Checking);
    assert!(r.server.ranges.lock().unwrap().is_empty());
    // Then it finds 0.3.0, downloads and installs it with nobody pressing anything.
    r.installed_ok().await;
    let phases: Vec<String> = r.events.lock().unwrap().iter().map(|e| e["phase"].as_str().unwrap().to_string()).collect();
    assert!(phases.iter().any(|p| p == "downloading"), "{phases:?}");
    assert!(!phases.iter().any(|p| p == "ready"), "nobody was in a room, so no wait: {phases:?}");
}

#[tokio::test]
async fn waits_until_nobody_is_in_a_room_before_installing() {
    let in_room = Arc::new(AtomicBool::new(true));
    let r = auto_rig("auto-room", in_room.clone()).await;
    tokio::spawn(r.up.clone().run());
    let up = r.up.clone();
    // Downloaded and checked in the background, but not installed mid-video.
    wait_for("ready", 30, || up.status().phase == Phase::Ready).await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(r.installed.lock().unwrap().is_none(), "never installs while someone is in a room");
    assert_eq!(r.phase(), Phase::Ready);
    // Checking again meanwhile doesn't start a second download.
    assert_eq!(r.up.check().await, Phase::Ready);
    // They leave the room: it installs.
    in_room.store(false, Ordering::SeqCst);
    r.installed_ok().await;
    assert_eq!(r.server.ranges.lock().unwrap().len(), 1, "downloaded once");
}

#[tokio::test]
async fn a_damaged_download_is_tried_again_at_the_next_check() {
    let r = auto_rig("auto-damaged", Arc::new(AtomicBool::new(false))).await;
    r.server.corrupt.store(true, Ordering::SeqCst);
    r.up.check().await; // starts the download by itself
    let up = r.up.clone();
    wait_for("failed", 30, || up.status().phase == Phase::Failed).await;
    assert!(r.installed.lock().unwrap().is_none());
    r.server.corrupt.store(false, Ordering::SeqCst);
    r.up.check().await;
    r.installed_ok().await;
}
