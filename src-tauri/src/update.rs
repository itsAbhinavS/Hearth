//! Automatic updates.
//!
//! Hearth never waits for the check when it opens. A minute after launch, and every
//! 30 minutes after that, it fetches `latest.json` from the newest GitHub release in
//! the background. While offline it tries again every 30 s.
//!
//! `latest.json` names the version, the installer's URL, size and SHA-256, and
//! carries an ed25519 signature over all of that (`signed_message`). Those top-level
//! fields are the Windows installer (the format every installed copy since 0.2.0
//! reads); `platforms` holds the Mac and Linux files, each signed the same way. The matching
//! public key is compiled in (`PUBLIC_KEY`), and `scripts/release.mjs` holds the
//! only way to sign. A manifest that doesn't verify, or isn't newer than this
//! copy, is ignored, so nobody can push an installer or a downgrade at us.
//!
//! When a newer version is found it downloads by itself (`Config::auto`), with a
//! progress bar in the corner of the app; nobody has to accept anything. The
//! download resumes with HTTP ranges: a dropped connection pauses and picks up again
//! by itself. The finished file must match the signed size and hash, then waits
//! (`Phase::Ready`) while someone is connected to the server (`Config::busy`), so nobody is cut
//! off mid-video. Then the installer (Tauri's NSIS, `/P /R`: progress only, start
//! Hearth again after) runs.

use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use ed25519_dalek::{Signature, VerifyingKey as PublicKey};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::{io::AsyncWriteExt, sync::Notify};

use crate::Emit;

/// The newest release's manifest. GitHub redirects this to the latest release.
pub const MANIFEST_URL: &str = "https://github.com/itsAbhinavS/Hearth/releases/latest/download/latest.json";
/// Releases must be signed with the matching private key (scripts/release.mjs).
pub const PUBLIC_KEY: &str = "0b29d9e60d954a3907a3fcf26b201a54db5aa63f106052ac0abacb366d819cf5";

const RECHECK: Duration = Duration::from_secs(60 * 60);
const RETRY_OFFLINE: Duration = Duration::from_secs(30);
const RETRY_DOWNLOAD: Duration = Duration::from_secs(10);
const PROGRESS_EVERY: Duration = Duration::from_millis(120);

const RUN: u8 = 0;
const PAUSE: u8 = 1;
const CANCEL: u8 = 2;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Manifest {
    pub version: String,
    #[serde(default)]
    pub notes: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
    pub signature: String,
    /// The other systems' files, by `Config::platform` ("macos", "linux-x86_64").
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub platforms: std::collections::BTreeMap<String, Asset>,
}

/// One system's file in `latest.json`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Asset {
    pub url: String,
    pub size: u64,
    pub sha256: String,
    pub signature: String,
}

impl Manifest {
    /// This manifest as seen by one system: its file in place of the Windows one.
    /// None when the release has nothing for it.
    pub fn for_platform(mut self, platform: Option<&str>) -> Option<Self> {
        if let Some(p) = platform {
            let a = self.platforms.remove(p)?;
            self.url = a.url;
            self.size = a.size;
            self.sha256 = a.sha256;
            self.signature = a.signature;
        }
        self.platforms.clear();
        Some(self)
    }
}

/// The exact bytes that are signed. scripts/release.mjs builds the same.
pub fn signed_message(version: &str, size: u64, sha256: &str, notes: &str) -> Vec<u8> {
    format!("hearth-update/1\n{version}\n{size}\n{sha256}\n{notes}").into_bytes()
}

impl Manifest {
    pub fn verify(&self, key: &PublicKey) -> Result<()> {
        let raw = data_encoding::HEXLOWER_PERMISSIVE
            .decode(self.signature.as_bytes())
            .context("signature isn't hex")?;
        let raw: [u8; 64] = raw.try_into().map_err(|_| anyhow!("signature is the wrong length"))?;
        let msg = signed_message(&self.version, self.size, &self.sha256, &self.notes);
        key.verify_strict(&msg, &Signature::from_bytes(&raw))
            .map_err(|_| anyhow!("signature doesn't match"))
    }
}

pub fn parse_key(hex: &str) -> Result<PublicKey> {
    let raw = data_encoding::HEXLOWER_PERMISSIVE.decode(hex.as_bytes())?;
    let raw: [u8; 32] = raw.try_into().map_err(|_| anyhow!("key is the wrong length"))?;
    Ok(PublicKey::from_bytes(&raw)?)
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// First check since launch, no answer yet.
    Checking,
    /// This is the newest version (or no release has been published yet).
    Current,
    /// Couldn't reach GitHub. Tries again every 30 s.
    Offline,
    /// A newer version exists. The app is blocked until it's installed.
    Available,
    Downloading,
    /// Stopped by the user, or by a dropped connection (`error` is set then).
    Paused,
    Verifying,
    /// Downloaded and checked; installs as soon as nobody is connected.
    Ready,
    Installing,
    /// The download was damaged or the installer wouldn't start.
    Failed,
}

#[derive(Clone, Debug, Serialize)]
pub struct Status {
    pub phase: Phase,
    pub current: String,
    pub version: Option<String>,
    pub notes: String,
    pub downloaded: u64,
    pub total: u64,
    /// Bytes per second, smoothed.
    pub speed: f64,
    pub error: Option<String>,
}

/// Runs the downloaded installer. The app sets this to start it and quit.
pub type Install = Arc<dyn Fn(&Path) -> Result<()> + Send + Sync>;

/// True while installing now would cut someone off (someone is connected).
pub type Busy = Arc<dyn Fn() -> bool + Send + Sync>;

/// How often a finished download looks again whether it can install yet.
const BUSY_POLL: Duration = Duration::from_secs(3);

pub struct Config {
    pub manifest_url: String,
    pub public_key: PublicKey,
    pub current: semver::Version,
    /// Where downloads go (…/updates).
    pub dir: PathBuf,
    pub install: Install,
    pub recheck: Duration,
    pub retry_offline: Duration,
    /// Download and install a newer version without asking (the app). Off, it waits
    /// for `download()`.
    pub auto: bool,
    /// How long `run` waits before the first check, so opening Hearth never waits on it.
    pub first_check: Duration,
    pub busy: Busy,
    /// Which file in `latest.json` is ours: None for the Windows installer at the top,
    /// else a key of `platforms`.
    pub platform: Option<String>,
    /// The downloaded file's name after `Hearth_<version>`, e.g. `_x64-setup.exe`.
    pub file_suffix: String,
}

impl Config {
    pub fn new(current: semver::Version, dir: PathBuf, install: Install) -> Self {
        Self {
            manifest_url: MANIFEST_URL.into(),
            public_key: parse_key(PUBLIC_KEY).expect("PUBLIC_KEY"),
            current,
            dir,
            install,
            recheck: RECHECK,
            retry_offline: RETRY_OFFLINE,
            auto: false,
            first_check: Duration::ZERO,
            busy: Arc::new(|| false),
            platform: None,
            file_suffix: "_x64-setup.exe".into(),
        }
    }
}

struct Inner {
    status: Status,
    manifest: Option<Manifest>,
    /// Paused by a dropped connection, not by the user: carry on when it's back.
    auto_resume: bool,
    last_emit: Instant,
}

pub struct Updater {
    cfg: Config,
    http: reqwest::Client,
    emit: Emit,
    inner: Mutex<Inner>,
    wake: Notify,
    stop: AtomicU8,
    /// One download at a time; a resume waits for a pause to finish.
    running: tokio::sync::Mutex<()>,
}

enum Fetched {
    Newer(Manifest),
    Nothing,
}

fn http_client(user_agent: &str) -> Result<reqwest::Client> {
    use rustls_platform_verifier::BuilderVerifierExt;
    // ring, like iroh: no extra C toolchain to build.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_platform_verifier()?
        .with_no_client_auth();
    Ok(reqwest::Client::builder()
        .tls_backend_preconfigured(tls)
        .user_agent(user_agent)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .build()?)
}

/// Turns a network error into words for the update screen.
fn describe(e: &anyhow::Error) -> String {
    if let Some(re) = e.downcast_ref::<reqwest::Error>() {
        if re.is_connect() || re.is_timeout() || re.is_request() || re.is_body() {
            return "Lost the connection. It'll carry on from where it stopped.".into();
        }
    }
    format!("{e:#}")
}

impl Updater {
    pub fn new(cfg: Config, emit: Emit) -> Result<Arc<Self>> {
        let http = http_client(&format!("Hearth/{}", cfg.current))?;
        std::fs::create_dir_all(&cfg.dir)?;
        let status = Status {
            phase: Phase::Checking,
            current: cfg.current.to_string(),
            version: None,
            notes: String::new(),
            downloaded: 0,
            total: 0,
            speed: 0.0,
            error: None,
        };
        let me = Arc::new(Self {
            cfg,
            http,
            emit,
            inner: Mutex::new(Inner { status, manifest: None, auto_resume: false, last_emit: Instant::now() }),
            wake: Notify::new(),
            stop: AtomicU8::new(RUN),
            running: tokio::sync::Mutex::new(()),
        });
        me.clean_old();
        Ok(me)
    }

    pub fn status(&self) -> Status {
        self.inner.lock().unwrap().status.clone()
    }

    fn update(&self, force: bool, f: impl FnOnce(&mut Inner)) {
        let snapshot = {
            let mut inner = self.inner.lock().unwrap();
            f(&mut inner);
            if !force && inner.last_emit.elapsed() < PROGRESS_EVERY {
                return;
            }
            inner.last_emit = Instant::now();
            inner.status.clone()
        };
        (self.emit)("update", json!(snapshot));
    }

    fn set(&self, f: impl FnOnce(&mut Inner)) {
        self.update(true, f)
    }

    fn phase(&self) -> Phase {
        self.inner.lock().unwrap().status.phase
    }

    fn file_name(&self, version: &str) -> String {
        format!("Hearth_{version}{}", self.cfg.file_suffix)
    }

    fn part_path(&self, version: &str) -> PathBuf {
        self.cfg.dir.join(format!("{}.part", self.file_name(version)))
    }

    /// Installers for this version or older are of no more use.
    fn clean_old(&self) {
        let Ok(entries) = std::fs::read_dir(&self.cfg.dir) else { return };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let version = name
                .strip_prefix("Hearth_")
                .and_then(|s| s.split('_').next())
                .and_then(|v| semver::Version::parse(v).ok());
            if version.is_none_or(|v| v <= self.cfg.current) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }

    async fn fetch(&self) -> Result<Fetched> {
        let res = self.http.get(&self.cfg.manifest_url).send().await?;
        if res.status() == reqwest::StatusCode::NOT_FOUND {
            // No release published yet.
            return Ok(Fetched::Nothing);
        }
        let res = res.error_for_status()?;
        let manifest: Manifest = match serde_json::from_slice::<Manifest>(&res.bytes().await?) {
            Ok(m) => match m.for_platform(self.cfg.platform.as_deref()) {
                Some(m) => m,
                // This release has nothing for this system.
                None => return Ok(Fetched::Nothing),
            },
            Err(e) => {
                tracing::warn!("update manifest unreadable: {e}");
                return Ok(Fetched::Nothing);
            }
        };
        if let Err(e) = manifest.verify(&self.cfg.public_key) {
            tracing::warn!("update manifest refused: {e:#}");
            return Ok(Fetched::Nothing);
        }
        let Ok(version) = semver::Version::parse(&manifest.version) else {
            tracing::warn!("update manifest has a bad version {:?}", manifest.version);
            return Ok(Fetched::Nothing);
        };
        if version <= self.cfg.current {
            return Ok(Fetched::Nothing);
        }
        Ok(Fetched::Newer(manifest))
    }

    /// Asks GitHub once. Returns the phase afterwards.
    pub async fn check(self: &Arc<Self>) -> Phase {
        if matches!(self.phase(), Phase::Downloading | Phase::Verifying | Phase::Ready | Phase::Installing) {
            return self.phase();
        }
        match self.fetch().await {
            Ok(Fetched::Newer(m)) => {
                let same = self.inner.lock().unwrap().manifest.as_ref().map(|o| o.version.clone())
                    == Some(m.version.clone());
                if !same {
                    tracing::info!("Hearth {} is out (this is {})", m.version, self.cfg.current);
                    let have = std::fs::metadata(self.part_path(&m.version)).map(|md| md.len()).unwrap_or(0);
                    self.set(|i| {
                        i.status.phase = if have > 0 { Phase::Paused } else { Phase::Available };
                        i.status.version = Some(m.version.clone());
                        i.status.notes = m.notes.clone();
                        i.status.downloaded = have.min(m.size);
                        i.status.total = m.size;
                        i.status.speed = 0.0;
                        i.status.error = None;
                        i.manifest = Some(m);
                        i.auto_resume = false;
                    });
                }
            }
            Ok(Fetched::Nothing) => {
                tracing::info!("update check: {} is the newest", self.cfg.current);
                if self.inner.lock().unwrap().manifest.is_none() {
                    self.set(|i| {
                        i.status.phase = Phase::Current;
                        i.status.error = None;
                    });
                }
            }
            Err(e) => {
                tracing::info!("update check failed: {e:#}");
                if matches!(self.phase(), Phase::Checking | Phase::Current | Phase::Offline) {
                    self.set(|i| i.status.phase = Phase::Offline);
                }
            }
        }
        let go = {
            let i = self.inner.lock().unwrap();
            let phase = i.status.phase;
            // Automatic: a new version (or one that failed last time, or was paused
            // part way through) downloads without anyone pressing anything.
            (i.auto_resume && phase == Phase::Paused)
                || (self.cfg.auto && i.manifest.is_some() && matches!(phase, Phase::Available | Phase::Paused | Phase::Failed))
        };
        if go {
            self.download();
        }
        self.phase()
    }

    /// Checks after `first_check`, then every `recheck`; every 30 s while offline.
    pub async fn run(self: Arc<Self>) {
        tokio::select! {
            _ = tokio::time::sleep(self.cfg.first_check) => {}
            _ = self.wake.notified() => {}
        }
        loop {
            let phase = self.check().await;
            let auto = self.inner.lock().unwrap().auto_resume;
            let wait = match phase {
                Phase::Offline | Phase::Checking => self.cfg.retry_offline,
                Phase::Paused if auto => RETRY_DOWNLOAD,
                _ => self.cfg.recheck,
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.wake.notified() => {}
            }
        }
    }

    /// Debug builds without a test server: report "current" and never check.
    pub async fn check_disabled(&self) {
        self.set(|i| i.status.phase = Phase::Current);
    }

    /// Check now (the UI calls this when Windows says the network is back).
    pub fn wake(&self) {
        self.wake.notify_one();
    }

    /// Starts or resumes the download. Installs when it's done.
    pub fn download(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            let _run = me.running.lock().await;
            let Some(m) = me.inner.lock().unwrap().manifest.clone() else { return };
            if matches!(me.phase(), Phase::Verifying | Phase::Ready | Phase::Installing) {
                return;
            }
            me.stop.store(RUN, Ordering::SeqCst);
            me.set(|i| {
                i.status.phase = Phase::Downloading;
                i.status.error = None;
                i.status.speed = 0.0;
                i.auto_resume = false;
            });
            match me.fetch_file(&m).await {
                Ok(true) => me.finish(&m).await,
                Ok(false) => {}
                Err(e) => {
                    tracing::info!("update download stopped: {e:#}");
                    let msg = describe(&e);
                    me.set(|i| {
                        i.status.phase = Phase::Paused;
                        i.status.speed = 0.0;
                        i.status.error = Some(msg);
                        i.auto_resume = true;
                    });
                }
            }
        });
    }

    pub fn pause(&self) {
        if self.phase() == Phase::Downloading {
            self.stop.store(PAUSE, Ordering::SeqCst);
        }
    }

    pub fn cancel(self: &Arc<Self>) {
        match self.phase() {
            Phase::Downloading => self.stop.store(CANCEL, Ordering::SeqCst),
            Phase::Paused | Phase::Failed => {
                if let Some(v) = self.inner.lock().unwrap().status.version.clone() {
                    let _ = std::fs::remove_file(self.part_path(&v));
                }
                self.set(|i| {
                    i.status.phase = Phase::Available;
                    i.status.downloaded = 0;
                    i.status.speed = 0.0;
                    i.status.error = None;
                    i.auto_resume = false;
                });
            }
            _ => {}
        }
    }

    /// Downloads into the part file. Ok(false) when paused or cancelled.
    async fn fetch_file(&self, m: &Manifest) -> Result<bool> {
        let part = self.part_path(&m.version);
        let mut have = std::fs::metadata(&part).map(|md| md.len()).unwrap_or(0);
        if have > m.size {
            std::fs::remove_file(&part)?;
            have = 0;
        }
        if have == m.size {
            return Ok(true);
        }
        let mut req = self.http.get(&m.url);
        if have > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={have}-"));
        }
        let res = req.send().await?;
        let append = match res.status() {
            reqwest::StatusCode::PARTIAL_CONTENT => true,
            reqwest::StatusCode::OK => false,
            reqwest::StatusCode::RANGE_NOT_SATISFIABLE => {
                std::fs::remove_file(&part)?;
                bail!("the download had to start again");
            }
            s => bail!("the server answered {s}"),
        };
        if !append {
            have = 0;
        }
        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(append)
            .truncate(!append)
            .open(&part)
            .await?;
        self.set(|i| i.status.downloaded = have);

        let mut stream = res.bytes_stream();
        let mut window = (Instant::now(), have);
        let mut speed = 0.0f64;
        loop {
            match self.stop.load(Ordering::SeqCst) {
                PAUSE => {
                    file.flush().await?;
                    self.set(|i| {
                        i.status.phase = Phase::Paused;
                        i.status.speed = 0.0;
                        i.status.downloaded = have;
                    });
                    return Ok(false);
                }
                CANCEL => {
                    drop(file);
                    let _ = tokio::fs::remove_file(&part).await;
                    self.set(|i| {
                        i.status.phase = Phase::Available;
                        i.status.downloaded = 0;
                        i.status.speed = 0.0;
                    });
                    return Ok(false);
                }
                _ => {}
            }
            let Some(chunk) = stream.next().await else { break };
            let chunk = chunk?;
            file.write_all(&chunk).await?;
            have += chunk.len() as u64;
            if have > m.size {
                drop(file);
                let _ = tokio::fs::remove_file(&part).await;
                bail!("the download is bigger than the release says");
            }
            let dt = window.0.elapsed().as_secs_f64();
            if dt >= 0.5 {
                let now = (have - window.1) as f64 / dt;
                speed = if speed == 0.0 { now } else { speed * 0.6 + now * 0.4 };
                window = (Instant::now(), have);
            }
            self.update(false, |i| {
                i.status.downloaded = have;
                i.status.speed = speed;
            });
        }
        file.flush().await?;
        if have < m.size {
            bail!("the connection closed early");
        }
        Ok(true)
    }

    /// Checks the finished file and starts the installer.
    async fn finish(&self, m: &Manifest) {
        self.set(|i| {
            i.status.phase = Phase::Verifying;
            i.status.downloaded = m.size;
            i.status.speed = 0.0;
        });
        let part = self.part_path(&m.version);
        let hash = {
            let part = part.clone();
            tokio::task::spawn_blocking(move || -> Result<(u64, String)> {
                use std::io::Read;
                let mut f = std::fs::File::open(&part)?;
                let mut h = Sha256::new();
                let mut buf = vec![0u8; 1 << 16];
                let mut n = 0u64;
                loop {
                    let got = f.read(&mut buf)?;
                    if got == 0 {
                        break;
                    }
                    h.update(&buf[..got]);
                    n += got as u64;
                }
                Ok((n, data_encoding::HEXLOWER.encode(&h.finalize())))
            })
            .await
        };
        let ok = matches!(&hash, Ok(Ok((n, sha))) if *n == m.size && sha.eq_ignore_ascii_case(&m.sha256));
        if !ok {
            tracing::warn!("update download didn't match the signed hash");
            let _ = std::fs::remove_file(&part);
            self.set(|i| {
                i.status.phase = Phase::Failed;
                i.status.downloaded = 0;
                i.status.error =
                    Some("The download was damaged, so it was thrown away. Please try again.".into());
            });
            return;
        }
        let exe = self.cfg.dir.join(self.file_name(&m.version));
        let _ = std::fs::remove_file(&exe);
        if let Err(e) = std::fs::rename(&part, &exe) {
            self.set(|i| {
                i.status.phase = Phase::Failed;
                i.status.error = Some(format!("Couldn't save the update: {e}"));
            });
            return;
        }
        // Never cut anyone off: wait until nobody is connected.
        if (self.cfg.busy)() {
            tracing::info!("Hearth {} is ready; installs once nobody is connected", m.version);
            self.set(|i| i.status.phase = Phase::Ready);
            while (self.cfg.busy)() {
                tokio::time::sleep(BUSY_POLL).await;
            }
        }
        self.set(|i| i.status.phase = Phase::Installing);
        tracing::info!("installing Hearth {}", m.version);
        if let Err(e) = (self.cfg.install)(&exe) {
            self.set(|i| {
                i.status.phase = Phase::Failed;
                i.status.error = Some(format!("Couldn't start the installer: {e:#}"));
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey as SecretKey};

    fn new_key() -> SecretKey {
        SecretKey::from_bytes(&rand::random())
    }

    fn signed(key: &SecretKey, version: &str) -> Manifest {
        let mut m = Manifest {
            version: version.into(),
            notes: "Group rooms".into(),
            url: "https://example.com/x.exe".into(),
            size: 1234,
            sha256: "ab".repeat(32),
            signature: String::new(),
            platforms: Default::default(),
        };
        let sig = key.sign(&signed_message(&m.version, m.size, &m.sha256, &m.notes));
        m.signature = data_encoding::HEXLOWER.encode(&sig.to_bytes());
        m
    }

    #[test]
    fn signatures() {
        let key = new_key();
        let good = signed(&key, "0.3.0");
        good.verify(&key.verifying_key()).unwrap();

        // Anything changed after signing is refused.
        for f in [
            |m: &mut Manifest| m.version = "9.0.0".into(),
            |m: &mut Manifest| m.size += 1,
            |m: &mut Manifest| m.sha256 = "cd".repeat(32),
            |m: &mut Manifest| m.notes.push('!'),
            |m: &mut Manifest| m.signature = "00".repeat(64),
            |m: &mut Manifest| m.signature = "zz".into(),
        ] {
            let mut bad = good.clone();
            f(&mut bad);
            assert!(bad.verify(&key.verifying_key()).is_err());
        }
        // Signed by someone else.
        assert!(good.verify(&new_key().verifying_key()).is_err());
    }

    #[test]
    fn compiled_key_parses() {
        parse_key(PUBLIC_KEY).unwrap();
        assert!(parse_key("abcd").is_err());
    }

    #[test]
    fn versions_compare_as_semver() {
        let v = |s: &str| semver::Version::parse(s).unwrap();
        assert!(v("0.10.0") > v("0.9.9"));
        assert!(v("1.0.0") > v("1.0.0-beta.2"));
        assert!(v("0.2.0") == v("0.2.0"));
    }

    #[test]
    fn platforms() {
        let key = new_key();
        let mut m = signed(&key, "0.4.0");
        // Every copy since 0.2.0 reads a manifest without `platforms`.
        let old: Manifest = serde_json::from_str(&serde_json::to_string(&m).unwrap()).unwrap();
        assert!(old.platforms.is_empty());
        assert_eq!(old.clone().for_platform(None), Some(old.clone()));
        assert_eq!(old.for_platform(Some("macos")), None);

        let mac = Asset { url: "https://example.com/mac.tar.gz".into(), size: 99, sha256: "cd".repeat(32), signature: String::new() };
        let sig = key.sign(&signed_message("0.4.0", mac.size, &mac.sha256, &m.notes));
        let mac = Asset { signature: data_encoding::HEXLOWER.encode(&sig.to_bytes()), ..mac };
        m.platforms.insert("macos".into(), mac.clone());
        let json = serde_json::to_string(&m).unwrap();
        let both: Manifest = serde_json::from_str(&json).unwrap();

        let win = both.clone().for_platform(None).unwrap();
        assert_eq!(win.url, "https://example.com/x.exe");
        win.verify(&key.verifying_key()).unwrap();

        let on_mac = both.clone().for_platform(Some("macos")).unwrap();
        assert_eq!((on_mac.url.as_str(), on_mac.size), (mac.url.as_str(), 99));
        on_mac.verify(&key.verifying_key()).unwrap();
        assert!(on_mac.platforms.is_empty());
        assert_eq!(both.for_platform(Some("linux-x86_64")), None);
    }
}
