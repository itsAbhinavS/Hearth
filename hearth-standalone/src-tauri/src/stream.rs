//! Local HTTP server the player reads from (127.0.0.1 only).
//!
//! The <video> element asks for byte ranges. Your own video is read straight from
//! its file. Someone else's comes piece by piece from whoever has it (Net::chunk),
//! with the next pieces already on their way (Net::watching), so it plays while it
//! streams, like a YouTube video. Nothing is written to disk.
//!
//!   /movie/{id}      a video in your library or in the room
//!   /thumb/{id}      its poster
//!   /preview/{token} a file the add-a-video pop-up is looking at (Library::preview)

use std::{path::PathBuf, sync::Arc};

use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::{
    library::{mime_of, Library, CHUNK_SIZE},
    net::Net,
};

#[derive(Clone)]
struct Ctx {
    library: Arc<Library>,
    net: Arc<Net>,
}

pub async fn start(library: Arc<Library>, net: Arc<Net>) -> anyhow::Result<u16> {
    let app = Router::new()
        .route("/movie/{id}", get(movie))
        .route("/thumb/{id}", get(thumb))
        .route("/preview/{token}", get(preview))
        .with_state(Ctx { library, net });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!("stream server stopped: {e}");
        }
    });
    Ok(port)
}

async fn thumb(State(ctx): State<Ctx>, Path(id): Path<String>) -> Response {
    match ctx.net.poster(&id).await {
        Some(bytes) => ([(header::CONTENT_TYPE, "image/jpeg"), (header::CACHE_CONTROL, "max-age=3600")], bytes).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

fn parse_range(headers: &HeaderMap, size: u64) -> Option<(u64, u64)> {
    let v = headers.get(header::RANGE)?.to_str().ok()?.strip_prefix("bytes=")?;
    let (a, b) = v.split_once('-')?;
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        (size.saturating_sub(n), size - 1)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() { size - 1 } else { b.parse::<u64>().ok()?.min(size - 1) };
        (start, end)
    };
    (start <= end && end < size).then_some((start, end))
}

/// Headers for a whole file or a range of it.
fn ranged(headers: &HeaderMap, size: u64, mime: &str) -> (axum::http::response::Builder, u64, u64) {
    let range = parse_range(headers, size);
    let (start, end) = range.unwrap_or((0, size - 1));
    let res = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, end - start + 1)
        .header(header::CACHE_CONTROL, "no-store");
    let res = if range.is_some() {
        res.status(StatusCode::PARTIAL_CONTENT).header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
    } else {
        res.status(StatusCode::OK)
    };
    (res, start, end)
}

async fn movie(State(ctx): State<Ctx>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let Some(m) = ctx.net.video(&id).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if m.size == 0 {
        return StatusCode::NOT_FOUND.into_response();
    }
    let (res, start, end) = ranged(&headers, m.size, if m.mime.is_empty() { "video/mp4" } else { &m.mime });
    ctx.net.watching(&id, (start / CHUNK_SIZE) as u32);

    let body_stream = futures_util::stream::unfold(start, move |pos| {
        let ctx = ctx.clone();
        let id = id.clone();
        async move {
            if pos > end {
                return None;
            }
            let chunk = (pos / CHUNK_SIZE) as u32;
            ctx.net.watching(&id, chunk);
            let piece = match ctx.net.chunk(&id, chunk).await {
                Ok(b) => b,
                Err(e) => return Some((Err(std::io::Error::other(e)), end + 1)),
            };
            let from = (pos - chunk as u64 * CHUNK_SIZE) as usize;
            let to = ((end - chunk as u64 * CHUNK_SIZE + 1) as usize).min(piece.len());
            if from >= to {
                return Some((Err(std::io::Error::other("short piece")), end + 1));
            }
            Some((Ok(piece.slice(from..to)), chunk as u64 * CHUNK_SIZE + to as u64))
        }
    });
    res.body(Body::from_stream(body_stream)).unwrap()
}

/// The file the add-a-video pop-up is showing, so the window can play it once to
/// read its length and a poster, and to check it plays at all.
async fn preview(State(ctx): State<Ctx>, Path(token): Path<String>, headers: HeaderMap) -> Response {
    let Some(path) = ctx.library.preview_path(&token) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match read_file_range(path, headers).await {
        Ok(r) => r,
        Err(e) => (StatusCode::NOT_FOUND, e.to_string()).into_response(),
    }
}

async fn read_file_range(path: PathBuf, headers: HeaderMap) -> anyhow::Result<Response> {
    let mut f = tokio::fs::File::open(&path).await?;
    let size = f.metadata().await?.len();
    if size == 0 {
        anyhow::bail!("empty file");
    }
    let (res, start, end) = ranged(&headers, size, mime_of(&path));
    // The window draws a poster frame from it onto a canvas, which needs this to be allowed
    // across origins. Only here: the token is random and lasts until the app closes.
    let res = res.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    f.seek(std::io::SeekFrom::Start(start)).await?;
    let body_stream = futures_util::stream::unfold((f, start), move |(mut f, pos)| async move {
        if pos > end {
            return None;
        }
        let n = (end - pos + 1).min(CHUNK_SIZE) as usize;
        let mut buf = vec![0u8; n];
        match f.read_exact(&mut buf).await {
            Ok(_) => Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buf)), (f, pos + n as u64))),
            Err(e) => Some((Err(e), (f, end + 1))),
        }
    });
    Ok(res.body(Body::from_stream(body_stream))?)
}
