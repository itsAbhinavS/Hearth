//! ffmpeg / ffprobe helpers.
//!
//! Every imported video becomes an MP4 with H.264 video + AAC audio and the index
//! (moov) at the front, so the player can start before the whole file exists.
//! If the source already fits, we only remux (seconds). Otherwise we re-encode on the
//! GPU when there is one (NVENC / QuickSync / AMF), else libx264.

use std::{path::Path, path::PathBuf, process::Stdio};

use anyhow::{bail, Context, Result};
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};

use crate::library::ProgressFn;

/// Highest video bitrate we stream as-is. Above this we re-encode so a normal
/// home upload can keep up.
const MAX_COPY_BITRATE: u64 = 8_000_000;

/// Where to find ffmpeg / ffprobe, in order:
/// 1. next to hearth.exe
/// 2. on PATH
/// 3. a winget install (Gyan.FFmpeg). Checked directly because a fresh winget
///    install only reaches PATH after the app restarts.
fn find_tool(name: &str) -> Option<PathBuf> {
    let file = format!("{name}.exe");
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())) {
        let local = dir.join(&file);
        if local.exists() {
            return Some(local);
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let p = dir.join(&file);
            if p.exists() {
                return Some(p);
            }
        }
    }
    let packages = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("Microsoft/WinGet/Packages");
    for pkg in std::fs::read_dir(packages).ok()?.flatten() {
        if !pkg.file_name().to_string_lossy().starts_with("Gyan.FFmpeg") {
            continue;
        }
        for build in std::fs::read_dir(pkg.path()).ok()?.flatten() {
            let p = build.path().join("bin").join(&file);
            if p.exists() {
                return Some(p);
            }
        }
    }
    None
}

fn tool(name: &str) -> PathBuf {
    find_tool(name).unwrap_or_else(|| PathBuf::from(name))
}

/// Importing needs ffmpeg. Only the host imports, so guests never need it.
pub fn ffmpeg_available() -> bool {
    find_tool("ffmpeg").is_some() && find_tool("ffprobe").is_some()
}

/// One-click install through winget (built into Windows 10/11). The user starts
/// this from the app's "Install ffmpeg" button.
pub async fn install_ffmpeg() -> Result<()> {
    let mut cmd = Command::new("winget");
    cmd.args([
        "install",
        "--id",
        "Gyan.FFmpeg",
        "-e",
        "--silent",
        "--accept-package-agreements",
        "--accept-source-agreements",
    ])
    .stdin(Stdio::null())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let out = cmd.output().await.context("winget isn't available on this PC")?;
    if !ffmpeg_available() {
        let msg = String::from_utf8_lossy(&out.stdout);
        bail!(
            "ffmpeg install didn't finish: {}",
            msg.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("unknown error").trim()
        );
    }
    Ok(())
}

fn command(name: &str) -> Command {
    let mut cmd = Command::new(tool(name));
    cmd.stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

#[derive(Debug, Default)]
struct Probe {
    video: Option<String>,
    pix_fmt: Option<String>,
    audio: Option<String>,
    duration: f64,
    video_bitrate: Option<u64>,
    height: u64,
}

async fn probe(src: &Path) -> Result<Probe> {
    let out = command("ffprobe")
        .args(["-v", "error", "-print_format", "json", "-show_streams", "-show_format"])
        .arg(src)
        .output()
        .await
        .context("ffmpeg isn't installed. Install it with: winget install Gyan.FFmpeg")?;
    if !out.status.success() {
        bail!("This file doesn't look like a video ffmpeg can read");
    }
    let v: Value = serde_json::from_slice(&out.stdout)?;
    let mut p = Probe::default();
    let num = |x: &Value| x.as_str().and_then(|s| s.parse::<f64>().ok());
    p.duration = num(&v["format"]["duration"]).unwrap_or(0.0);
    let total_bitrate = num(&v["format"]["bit_rate"]).map(|b| b as u64);
    for s in v["streams"].as_array().into_iter().flatten() {
        match s["codec_type"].as_str() {
            Some("video") if p.video.is_none() && s["disposition"]["attached_pic"].as_i64() != Some(1) => {
                p.video = s["codec_name"].as_str().map(String::from);
                p.pix_fmt = s["pix_fmt"].as_str().map(String::from);
                p.video_bitrate = num(&s["bit_rate"]).map(|b| b as u64).or(total_bitrate);
                p.height = s["height"].as_u64().unwrap_or(0);
            }
            Some("audio") if p.audio.is_none() => {
                p.audio = s["codec_name"].as_str().map(String::from);
            }
            _ => {}
        }
    }
    if p.video.is_none() {
        bail!("No video stream in this file");
    }
    Ok(p)
}

fn encoder_args(encoder: &str) -> Vec<&'static str> {
    match encoder {
        "h264_nvenc" => vec!["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "5M", "-maxrate", "6M", "-bufsize", "12M"],
        "h264_qsv" => vec!["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "23", "-maxrate", "6M", "-bufsize", "12M"],
        "h264_amf" => vec!["-c:v", "h264_amf", "-quality", "balanced", "-rc", "vbr_peak", "-b:v", "5M", "-maxrate", "6M"],
        _ => vec!["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-maxrate", "6M", "-bufsize", "12M"],
    }
}

/// Convert `src` into `out`. Returns the duration in seconds.
pub async fn convert(src: &Path, out: &Path, progress: ProgressFn) -> Result<f64> {
    let p = probe(src).await?;
    let copy_video = p.video.as_deref() == Some("h264")
        && p.pix_fmt.as_deref() == Some("yuv420p")
        && p.video_bitrate.is_none_or(|b| b <= MAX_COPY_BITRATE);
    let copy_audio = p.audio.as_deref() == Some("aac");

    let encoders: Vec<&str> = if copy_video {
        vec!["copy"]
    } else {
        vec!["h264_nvenc", "h264_qsv", "h264_amf", "libx264"]
    };

    let mut last_err = String::new();
    for enc in encoders {
        let stage = if enc == "copy" { "Getting it ready" } else { "Converting for streaming" };
        let mut cmd = command("ffmpeg");
        cmd.args(["-hide_banner", "-y", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-i"])
            .arg(src)
            .args(["-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1"]);
        if enc == "copy" {
            cmd.args(["-c:v", "copy"]);
        } else {
            cmd.args(encoder_args(enc));
            cmd.args(["-pix_fmt", "yuv420p", "-profile:v", "high"]);
            if p.height > 1080 {
                cmd.args(["-vf", "scale=-2:1080"]);
            }
        }
        if copy_audio {
            cmd.args(["-c:a", "copy"]);
        } else {
            cmd.args(["-c:a", "aac", "-b:a", "192k", "-ac", "2"]);
        }
        cmd.args(["-movflags", "+faststart", "-f", "mp4"]).arg(out);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

        let mut child = cmd.spawn().context("couldn't start ffmpeg")?;
        let stdout = child.stdout.take().unwrap();
        let mut lines = BufReader::new(stdout).lines();
        let dur = p.duration.max(1.0);
        let progress2 = progress.clone();
        let reader = tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.parse::<f64>().ok()) {
                    progress2(stage, (us / 1_000_000.0 / dur).clamp(0.0, 1.0));
                }
            }
        });
        let output = child.wait_with_output().await?;
        let _ = reader.await;
        if output.status.success() {
            return Ok(p.duration);
        }
        last_err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        tracing::warn!("ffmpeg with {enc} failed: {last_err}");
    }
    bail!("Couldn't convert this video: {}", last_err.lines().last().unwrap_or("ffmpeg failed"))
}

/// How long a video is, read with ffprobe (for the upload pop-up).
pub async fn duration(src: &Path) -> Result<f64> {
    Ok(probe(src).await?.duration)
}

pub async fn thumbnail(movie: &Path, out: &Path, duration: f64) -> Result<()> {
    let at = format!("{:.2}", (duration * 0.15).min(300.0));
    let status = command("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-y", "-ss", &at, "-i"])
        .arg(movie)
        .args(["-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4"])
        .arg(out)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await?;
    if !status.success() || !out.exists() {
        bail!("no thumbnail");
    }
    Ok(())
}
