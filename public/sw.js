// Hearth web's service worker: lets a plain <video> play a video that lives on someone
// else's computer. The player asks for /stream/<id> with byte ranges, like any web
// video; this answers from the page, which gets the bytes through Hearth Server
// (src/client/stream.ts and client.ts). Nothing else on the site is touched.

const CHUNK = 256 * 1024;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  const m = url.pathname.match(/\/stream\/([a-z0-9]{8,32})$/);
  if (m) e.respondWith(stream(e, m[1]));
});

function ask(client, msg) {
  return new Promise((done) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => done(null), 120000);
    ch.port1.onmessage = (ev) => {
      clearTimeout(t);
      done(ev.data);
    };
    client.postMessage(msg, [ch.port2]);
  });
}

async function pageFor(e) {
  if (e.clientId) {
    const c = await self.clients.get(e.clientId);
    if (c) return c;
  }
  const all = await self.clients.matchAll({ type: "window" });
  return all.find((c) => c.focused) || all[0] || null;
}

async function stream(e, id) {
  const client = await pageFor(e);
  if (!client) return new Response(null, { status: 503 });
  const meta = await ask(client, { type: "hearth-meta", id });
  if (!meta) return new Response(null, { status: 404 });
  const size = meta.size;
  const range = /bytes=(\d*)-(\d*)/.exec(e.request.headers.get("range") || "");
  let start = 0;
  let end = size - 1;
  if (range) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
    } else if (range[2]) {
      start = Math.max(0, size - Number(range[2]));
    }
  }
  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  let pos = start;
  const body = new ReadableStream(
    {
      async pull(ctrl) {
        if (pos > end) {
          ctrl.close();
          return;
        }
        const upto = Math.min(end + 1, pos + CHUNK);
        const buf = await ask(client, { type: "hearth-read", id, start: pos, end: upto });
        if (!buf || !buf.byteLength) {
          ctrl.error(new Error("Hearth: couldn't read the video"));
          return;
        }
        ctrl.enqueue(new Uint8Array(buf));
        pos += buf.byteLength;
      },
    },
    { highWaterMark: 8 },
  );
  const headers = {
    "Content-Type": meta.type || "video/mp4",
    "Content-Length": String(end - start + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  return new Response(body, { status: range ? 206 : 200, headers });
}
