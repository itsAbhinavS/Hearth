//! The few things Hearth Server does differently on Windows, macOS and Linux:
//! keeping the computer awake, opening a link, and installing an update.

#[cfg(not(windows))]
use std::sync::Mutex;
use std::{io, path::Path};

/// Which file in `latest.json` this system takes (None: the Windows installer).
#[cfg(windows)]
pub const UPDATE_PLATFORM: Option<&str> = None;
#[cfg(target_os = "macos")]
pub const UPDATE_PLATFORM: Option<&str> = Some("macos");
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub const UPDATE_PLATFORM: Option<&str> = Some("linux-x86_64");
#[cfg(all(target_os = "linux", not(target_arch = "x86_64")))]
pub const UPDATE_PLATFORM: Option<&str> = Some("linux-other");

/// How the downloaded file is named after `Hearth_<version>`.
#[cfg(windows)]
pub const UPDATE_SUFFIX: &str = "_x64-setup.exe";
#[cfg(target_os = "macos")]
pub const UPDATE_SUFFIX: &str = "_universal.app.tar.gz";
#[cfg(target_os = "linux")]
pub const UPDATE_SUFFIX: &str = "_amd64.AppImage";

// ------------------------------------------------------------------ keep awake

/// While the server is on, the computer shouldn't go to sleep under people
/// watching. The screen can still turn off.
#[cfg(windows)]
pub fn keep_awake(on: bool) {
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

/// The process holding the computer awake while the server is on.
#[cfg(not(windows))]
static AWAKE: Mutex<Option<std::process::Child>> = Mutex::new(None);

/// macOS: `caffeinate -i` (no idle sleep), tied to Hearth so it ends with it.
/// Linux: a systemd-inhibit sleep lock, held by a `cat` that ends when Hearth closes
/// its input (on Stop, or when Hearth quits for any reason).
#[cfg(not(windows))]
pub fn keep_awake(on: bool) {
    use std::process::{Command, Stdio};
    let mut held = AWAKE.lock().unwrap();
    if on == held.is_some() {
        return;
    }
    if let Some(mut child) = held.take() {
        drop(child.stdin.take());
        let _ = child.kill();
        let _ = child.wait();
        return;
    }
    #[cfg(target_os = "macos")]
    let child = Command::new("/usr/bin/caffeinate")
        .args(["-i", "-w", &std::process::id().to_string()])
        .stdin(Stdio::null())
        .spawn();
    #[cfg(not(target_os = "macos"))]
    let child = Command::new("systemd-inhibit")
        .args(["--what=sleep", "--who=Hearth", "--why=Hearth Server is on", "--mode=block", "cat"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    match child {
        Ok(c) => *held = Some(c),
        Err(e) => tracing::warn!("couldn't keep the computer awake: {e}"),
    }
}

// ------------------------------------------------------------------ WebRTC on macOS

/// Like Safari, WKWebView hides this computer's own addresses from WebRTC (it gives
/// out a random .local name, or nothing, instead). Browsers on the same network, or
/// on the same Mac, then can't reach the server. Windows has the same switched off
/// (`WebRtcHideLocalIpsWithMdns` in tauri.conf.json); here it's WebKit's own
/// preferences, set only if this WebKit has them.
#[cfg(target_os = "macos")]
pub fn show_local_addresses(webview: *mut std::ffi::c_void) {
    use objc2::{msg_send, runtime::{AnyObject, Bool, Sel}, sel};
    if webview.is_null() {
        return;
    }
    // SAFETY: `webview` is the window's WKWebView, used on the main thread
    // (with_webview runs there); every selector is checked before it's sent.
    unsafe {
        let wv = webview as *mut AnyObject;
        let config: *mut AnyObject = msg_send![wv, configuration];
        let prefs: *mut AnyObject = msg_send![config, preferences];
        let has = |s: Sel| -> bool { let r: Bool = msg_send![prefs, respondsToSelector: s]; r.as_bool() };
        if has(sel!(_setWebRTCMDNSICECandidatesEnabled:)) {
            let _: () = msg_send![prefs, _setWebRTCMDNSICECandidatesEnabled: Bool::NO];
            tracing::info!("WebRTC: mDNS names off");
        }
        if has(sel!(_setICECandidateFilteringEnabled:)) {
            let _: () = msg_send![prefs, _setICECandidateFilteringEnabled: Bool::NO];
            tracing::info!("WebRTC: address filtering off");
        }
    }
}

// ------------------------------------------------------------------ links

/// Hands a web address to the default browser.
pub fn open_url(url: &str) -> io::Result<()> {
    // explorer returns 1 even when it works, so only a failure to start counts.
    #[cfg(windows)]
    let cmd = "explorer";
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(target_os = "linux")]
    let cmd = "xdg-open";
    let mut c = std::process::Command::new(cmd);
    c.arg(url);
    #[cfg(target_os = "linux")]
    clean_appimage_env(&mut c);
    c.spawn().map(|_| ())
}

// ------------------------------------------------------------------ updates

/// Whether this copy can replace itself: always on Windows (the installer does it);
/// on macOS when the folder holding Hearth.app can be written to (not a disk image);
/// on Linux only as an AppImage in a folder that can be written to.
#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn can_update() -> bool {
    #[cfg(windows)]
    return true;
    #[cfg(not(windows))]
    return target().map(|t| writable(t.parent().unwrap_or(Path::new("/")))).unwrap_or(false);
}

/// Installs the downloaded, checked file and starts the new version. Hearth quits
/// straight after.
pub fn install(file: &Path) -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        // Passive: a progress window only, and Hearth starts again when it's done.
        std::process::Command::new(file).args(["/P", "/R"]).spawn()?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        use anyhow::{bail, Context};
        // The new Hearth.app comes as a .tar.gz: unpack it next to this one, swap
        // the two folders, start the new one.
        let bundle = target().context("Hearth isn't running from Hearth.app")?;
        let parent = bundle.parent().context("no folder")?;
        let stage = parent.join(".hearth-update");
        let _ = std::fs::remove_dir_all(&stage);
        std::fs::create_dir_all(&stage)?;
        let ok = std::process::Command::new("/usr/bin/tar").arg("-xzf").arg(file).arg("-C").arg(&stage).status()?;
        let new = stage.join("Hearth.app");
        if !ok.success() || !new.join("Contents/MacOS").is_dir() {
            let _ = std::fs::remove_dir_all(&stage);
            bail!("the update didn't unpack");
        }
        let old = parent.join(".Hearth.app.old");
        let _ = std::fs::remove_dir_all(&old);
        std::fs::rename(&bundle, &old)?;
        if let Err(e) = std::fs::rename(&new, &bundle) {
            let _ = std::fs::rename(&old, &bundle);
            bail!("couldn't put the new version in place: {e}");
        }
        let _ = std::fs::remove_dir_all(&old);
        let _ = std::fs::remove_dir_all(&stage);
        std::process::Command::new("/usr/bin/open").arg("-n").arg(&bundle).spawn()?;
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        use anyhow::Context;
        use std::os::unix::fs::PermissionsExt;
        // Swap the AppImage file for the new one and start it. The running copy
        // keeps its old file open until it quits.
        let image = target().context("Hearth isn't running as an AppImage")?;
        let tmp = image.with_file_name(format!(
            ".{}.update",
            image.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
        ));
        std::fs::copy(file, &tmp)?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&tmp, &image)?;
        let mut c = std::process::Command::new(&image);
        clean_appimage_env(&mut c);
        c.spawn()?;
        Ok(())
    }
}

/// What an update replaces: Hearth.app on macOS, the AppImage file on Linux.
#[cfg(target_os = "macos")]
fn target() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    // …/Hearth.app/Contents/MacOS/hearth
    let bundle = exe.ancestors().nth(3)?.to_path_buf();
    (bundle.extension()? == "app").then_some(bundle)
}

#[cfg(target_os = "linux")]
fn target() -> Option<std::path::PathBuf> {
    let p = std::path::PathBuf::from(std::env::var_os("APPIMAGE")?);
    p.is_file().then_some(p)
}

#[cfg(not(windows))]
fn writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".hearth-write-test-{}", std::process::id()));
    let ok = std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// An AppImage sets paths into its own mount for itself (libraries, GTK modules).
/// Programs it starts shouldn't inherit them: the browser would load the wrong
/// libraries, and a new Hearth would look inside the old mount, which goes away.
#[cfg(target_os = "linux")]
fn clean_appimage_env(c: &mut std::process::Command) {
    let Some(dir) = std::env::var_os("APPDIR").map(|d| d.to_string_lossy().to_string()) else { return };
    for (k, v) in std::env::vars_os() {
        if v.to_string_lossy().contains(&dir) {
            c.env_remove(&k);
        }
    }
    for k in ["APPDIR", "APPIMAGE", "ARGV0", "OWD"] {
        c.env_remove(k);
    }
}
