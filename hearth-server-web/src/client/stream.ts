// The page's half of streaming: the service worker (public/sw.js) asks for a video's
// size and for byte ranges, and this answers from the Hearth client.

import type { HearthClient } from "./client";

const BASE = import.meta.env.BASE_URL;

/** Where the player loads a video from. */
export const streamUrl = (id: string) => `${BASE}stream/${id}`;

/** True once the service worker controls this page, so the player can stream. */
export async function startStreaming(client: HearthClient): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const port = e.ports[0];
    const m = e.data as { type: string; id: string; start: number; end: number };
    if (!port || !m || typeof m.id !== "string") return;
    if (m.type === "hearth-meta") {
      port.postMessage(client.meta(m.id));
    } else if (m.type === "hearth-read") {
      client.read(m.id, m.start, m.end).then(
        (bytes) => {
          // A copy of its own, so handing it over never empties the page's cache.
          const out = bytes.slice();
          port.postMessage(out.buffer, [out.buffer]);
        },
        () => port.postMessage(null),
      );
    }
  });
  try {
    await navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE });
    await navigator.serviceWorker.ready;
  } catch {
    return false;
  }
  if (navigator.serviceWorker.controller) return true;
  // First visit: the worker takes over this page as soon as it's active.
  await new Promise<void>((done) => {
    const t = window.setTimeout(done, 4000);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      clearTimeout(t);
      done();
    });
  });
  return !!navigator.serviceWorker.controller;
}
