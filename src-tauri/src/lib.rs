//! Hearth Server, the Windows app.
//!
//! The server itself runs in the window (`src/server/engine.ts`): WebView2 has WebRTC,
//! so the browsers of friends and family connect to it directly. This side only does
//! what a page can't: keeps the PC awake while the server is on, updates Hearth by
//! itself (never while someone is connected) and opens Hearth web in the browser.

pub mod update;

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

/// %APPDATA%/Hearth, or HEARTH_DATA_DIR when set.
fn data_dir(app: &tauri::App) -> PathBuf {
    if let Ok(dir) = std::env::var("HEARTH_DATA_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("Hearth");
    }
    app.path().app_data_dir().expect("no app data dir")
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
/// ties "keep the PC awake" to the thread that asks.
#[tauri::command]
fn server_state(state: State, running: bool, busy: bool) {
    state.running.store(running, Ordering::SeqCst);
    state.busy.store(running && busy, Ordering::SeqCst);
    keep_awake(running);
}

/// True once, right after Hearth restarted itself for an update while the server was on.
#[tauri::command]
fn take_resume(state: State) -> bool {
    std::fs::remove_file(state.dir.join(RESUME_FILE)).is_ok()
}

/// Opens Hearth web in the default browser.
#[tauri::command]
fn open_web() -> Result<(), String> {
    #[cfg(windows)]
    {
        // explorer hands a URL to the default browser. It returns 1 even when it works,
        // so only a failure to start it counts.
        std::process::Command::new("explorer").arg(WEB_URL).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        Err(format!("Open {WEB_URL} in your browser."))
    }
}

/// While the server is on, the PC shouldn't go to sleep under people watching. The
/// screen can still turn off.
#[cfg(windows)]
fn keep_awake(on: bool) {
    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(flags: u32) -> u32;
    }
    let flags = if on { ES_CONTINUOUS | ES_SYSTEM_REQUIRED } else { ES_CONTINUOUS };
    // SAFETY: a plain Win32 call with no pointers.
    unsafe {
        SetThreadExecutionState(flags);
    }
}

#[cfg(not(windows))]
fn keep_awake(_on: bool) {}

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
        // Passive: a progress window only, and Hearth starts again when it's done.
        std::process::Command::new(exe).args(["/P", "/R"]).spawn()?;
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
    #[cfg(not(debug_assertions))]
    let enabled = true;
    let updater = update::Updater::new(cfg, emit)?;
    if enabled {
        tauri::async_runtime::spawn(updater.clone().run());
    } else {
        tauri::async_runtime::block_on(updater.check_disabled());
    }
    Ok(updater)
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
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![update_status, update_check, server_state, take_resume, open_web])
        .run(tauri::generate_context!())
        .expect("error while running Hearth");
}
