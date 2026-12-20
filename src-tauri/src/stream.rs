//! Local HTTP server the player reads from (127.0.0.1 only).
//!
//! The <video> element asks for byte ranges. If the bytes are on disk we send them
//! straight away. If not (guest still downloading) we tell the downloader to fetch
//! that part next and send it as soon as it lands. That is what makes
//! "play while downloading" work, just like a YouTube video loading as it plays.

use std::{sync::Arc, time::Duration};

use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};

use crate::{
    library::{Library, CHUNK_SIZE},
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
    match tokio::fs::read(ctx.library.thumb_path(&id)).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, "image/jpeg"), (header::CACHE_CONTROL, "max-age=3600")], bytes).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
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

async fn movie(State(ctx): State<Ctx>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    // Playing it here counts as opening it (see Library::touch).
    ctx.library.touch(&id);
    // Guest side: make sure the download is running before we start waiting on it.
    if !ctx.library.is_complete(&id) {
        if let Err(e) = ctx.net.ensure_download(&id).await {
            return (StatusCode::SERVICE_UNAVAILABLE, e.to_string()).into_response();
        }
    }
    let Some(manifest) = ctx.library.manifest(&id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let size = manifest.size;
    let ranged = parse_range(&headers, size);
    let (start, end) = ranged.unwrap_or((0, size - 1));

    let body_stream = futures_util::stream::unfold(start, move |pos| {
        let ctx = ctx.clone();
        let id = id.clone();
        async move {
            if pos > end {
                return None;
            }
            let chunk = (pos / CHUNK_SIZE) as u32;
            if let Err(e) = wait_for_chunk(&ctx, &id, chunk).await {
                return Some((Err(std::io::Error::other(e)), end + 1));
            }
            let chunk_end = ((chunk as u64 + 1) * CHUNK_SIZE - 1).min(end);
            let lib = ctx.library.clone();
            let id2 = id.clone();
            let res = tokio::task::spawn_blocking(move || lib.read_range(&id2, pos, chunk_end - pos + 1)).await;
            match res {
                Ok(Ok(bytes)) => Some((Ok(bytes), chunk_end + 1)),
                Ok(Err(e)) => Some((Err(std::io::Error::other(e)), end + 1)),
                Err(e) => Some((Err(std::io::Error::other(e)), end + 1)),
            }
        }
    });

    let mut res = Response::builder()
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, end - start + 1)
        .header(header::CACHE_CONTROL, "no-store");
    res = if ranged.is_some() {
        res.status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
    } else {
        res.status(StatusCode::OK)
    };
    res.body(Body::from_stream(body_stream)).unwrap()
}

async fn wait_for_chunk(ctx: &Ctx, id: &str, chunk: u32) -> anyhow::Result<()> {
    let mut rx = ctx.library.subscribe();
    loop {
        if ctx.library.has_chunk(id, chunk) {
            return Ok(());
        }
        if !ctx.library.has(id) {
            anyhow::bail!("video removed");
        }
        ctx.net.set_playhead(id, chunk);
        if tokio::time::timeout(Duration::from_secs(10), rx.changed()).await.is_err() {
            // Nothing arrived for a while: give up only if the host is gone.
            if !ctx.net.is_connected().await {
                anyhow::bail!("host disconnected");
            }
            let _ = ctx.net.ensure_download(id).await;
        }
    }
}
