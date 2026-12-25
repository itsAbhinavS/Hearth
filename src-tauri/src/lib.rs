//! Hearth Server, the desktop app for Windows, macOS and Linux.
//!
//! The server itself runs in the window (`src/server/engine.ts`): WebView2 (Windows)
//! and WKWebView (macOS) have WebRTC, so the browsers of friends and family connect to
//! it directly. Linux's WebKitGTK has none, so there the page's WebRTC is `rtc.rs`.
//! This side only does what a page can't: keeps the computer awake while the server
//! is on, updates Hearth by itself (never while someone is connected) and opens
//! Hearth web in the browser.

mod system;
pub mod update;
#[cfg(native_rtc)]
pub mod rtc;

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use serde_json::Value;
use tauri::{Emitter, Manager};

/// Sends an event to the UI.
pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Where Hearth web lives. The only page `open_web` opens.
const WEB_URL: &str = "https://itsabhinavs.github.io/Hearth/";

/// Written just before an update installs while the server is on, so the new
/// version starts the server again by itself.
const RESUME_FILE: &str = "resume-server";

pub struct AppState {
    pub updater: Arc<update::Updater>,
    dir: PathBuf,
    /// The server is on.
    running: Arc<AtomicBool>,
    /// Someone is connected: an update waits.
    busy: Arc<AtomicBool>,
}

type State<'a> = tauri::State<'a, Arc<AppState>>;

/// HEARTH_DATA_DIR when set, else a Hearth folder in the system's place for app
/// data: %APPDATA% on Windows, ~/Library/Application Support on macOS,
/// ~/.local/share on Linux.
fn data_dir(app: &tauri::App) -> PathBuf {
    if let Ok(dir) = std::env::var("HEARTH_DATA_DIR") {
        return PathBuf::from(dir);
    }
    #[cfg(windows)]
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("Hearth");
    }
    match app.path().data_dir() {
        Ok(dir) => dir.join("Hearth"),
        Err(_) => app.path().app_data_dir().expect("no app data dir"),
    }
}

#[tauri::command]
fn update_status(state: State) -> update::Status {
    state.updater.status()
}

#[tauri::command]
fn update_check(state: State) {
    state.updater.wake();
}

/// The server started or stopped, or people came or went. A plain (not async)
/// command, so it runs on the main thread, which lives as long as the app: Windows
/// ties "keep the computer awake" to the thread that asks.
#[tauri::command]
fn server_state(state: State, running: bool, busy: bool) {
    state.running.store(running, Ordering::SeqCst);
    state.busy.store(running && busy, Ordering::SeqCst);
    system::keep_awake(running);
}

/// True where the page's WebRTC comes from Rust (`rtc.rs`): Linux, or a test build
/// with the native-rtc feature and HEARTH_NATIVE_RTC set.
#[tauri::command]
fn native_rtc() -> bool {
    cfg!(target_os = "linux") || (cfg!(native_rtc) && std::env::var_os("HEARTH_NATIVE_RTC").is_some())
}

/// True once, right after Hearth restarted itself for an update while the server was on.
#[tauri::command]
fn take_resume(state: State) -> bool {
    std::fs::remove_file(state.dir.join(RESUME_FILE)).is_ok()
}

/// Automated tests (scripts/e2e.mjs) set HEARTH_TEST_REPORT to a file: the server
/// starts by itself and the page keeps writing its token and numbers there.
#[tauri::command]
fn test_mode() -> bool {
    std::env::var_os("HEARTH_TEST_REPORT").is_some()
}

#[tauri::command]
fn test_report(text: String) -> Result<(), String> {
    let Some(path) = std::env::var_os("HEARTH_TEST_REPORT") else { return Err("not testing".into()) };
    std::fs::write(path, text).map_err(|e| e.to_string())
}

/// Opens Hearth web in the default browser.
#[tauri::command]
fn open_web() -> Result<(), String> {
    system::open_url(WEB_URL).map_err(|e| format!("Couldn't open the browser ({e}). Go to {WEB_URL}"))
}

/// The update checker, fully automatic: it never holds up opening Hearth, checks a
/// minute after launch and then every 30 minutes, downloads a new version by itself
/// and installs it once nobody is connected. Debug builds only check when
/// HEARTH_UPDATE_URL points at a test server (HEARTH_UPDATE_KEY = its public key;
/// HEARTH_UPDATE_FIRST_SECS shortens the first wait).
fn start_updater(
    app: &tauri::App,
    dir: &std::path::Path,
    emit: Emit,
    running: Arc<AtomicBool>,
    busy: Arc<AtomicBool>,
) -> anyhow::Result<Arc<update::Updater>> {
    let handle = app.handle().clone();
    let resume = dir.join(RESUME_FILE);
    let install: update::Install = Arc::new(move |exe: &std::path::Path| {
        // The new version starts the server again if it was on.
        if running.load(Ordering::SeqCst) {
            let _ = std::fs::write(&resume, b"1");
        }
        #[cfg(debug_assertions)]
        if std::env::var_os("HEARTH_UPDATE_DRY_RUN").is_some() {
            tracing::info!("dry run: would install {}", exe.display());
            return Ok(());
        }
        system::install(exe)?;
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(700)).await;
            handle.exit(0);
        });
        Ok(())
    });
    let current = app.package_info().version.clone();
    #[allow(unused_mut)]
    let mut cfg = update::Config::new(current, dir.join("updates"), install);
    cfg.auto = true;
    cfg.first_check = std::time::Duration::from_secs(60);
    cfg.recheck = std::time::Duration::from_secs(30 * 60);
    cfg.busy = Arc::new(move || busy.load(Ordering::SeqCst));
    cfg.platform = system::UPDATE_PLATFORM.map(String::from);
    cfg.file_suffix = system::UPDATE_SUFFIX.into();
    #[cfg(debug_assertions)]
    let enabled = match std::env::var("HEARTH_UPDATE_URL") {
        Ok(url) => {
            cfg.manifest_url = url;
            if let Ok(key) = std::env::var("HEARTH_UPDATE_KEY") {
                cfg.public_key = update::parse_key(&key)?;
            }
            if let Some(secs) = std::env::var("HEARTH_UPDATE_RETRY_SECS").ok().and_then(|s| s.parse().ok()) {
                cfg.retry_offline = std::time::Duration::from_secs(secs);
            }
            if let Some(secs) = std::env::var("HEARTH_UPDATE_FIRST_SECS").ok().and_then(|s| s.parse().ok()) {
                cfg.first_check = std::time::Duration::from_secs(secs);
            }
            true
        }
        Err(_) => false,
    };
    // Only where Hearth can replace itself (on Linux, the AppImage).
    #[cfg(not(debug_assertions))]
    let enabled = system::can_update();
    let updater = update::Updater::new(cfg, emit)?;
    if enabled {
        tauri::async_runtime::spawn(updater.clone().run());
    } else {
        tauri::async_runtime::block_on(updater.check_disabled());
    }
    Ok(updater)
}

#[cfg(not(native_rtc))]
fn handlers() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![update_status, update_check, server_state, take_resume, open_web, native_rtc, test_mode, test_report]
}

#[cfg(native_rtc)]
fn handlers() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        update_status,
        update_check,
        server_state,
        take_resume,
        open_web,
        native_rtc,
        test_mode,
        test_report,
        rtc::rtc_open,
        rtc::rtc_channel,
        rtc::rtc_answer,
        rtc::rtc_send,
        rtc::rtc_close_channel,
        rtc::rtc_close,
    ]
}

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "hearth_lib=info".into()),
        )
        .init();

    tauri::Builder::default()
        .setup(|app| {
            let dir = data_dir(app);
            std::fs::create_dir_all(&dir)?;
            let handle = app.handle().clone();
            let emit: Emit = Arc::new(move |event, payload| {
                let _ = handle.emit(event, payload);
            });
            let running = Arc::new(AtomicBool::new(false));
            let busy = Arc::new(AtomicBool::new(false));
            let updater = start_updater(app, &dir, emit, running.clone(), busy.clone())?;
            app.manage(Arc::new(AppState { updater, dir, running, busy }));
            #[cfg(native_rtc)]
            app.manage(Arc::new(rtc::Rtc::default()));
            #[cfg(target_os = "macos")]
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.with_webview(|wv| system::show_local_addresses(wv.inner()));
            }
            Ok(())
        })
        .invoke_handler(handlers())
        .run(tauri::generate_context!())
        .expect("error while running Hearth");
}
