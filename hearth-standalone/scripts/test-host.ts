/**
 * A host with no window, for testing the Android app in CI: runs the Rust test host
 * (src-tauri/examples/test_host.rs, which keeps the room and serves the video) and the
 * host's playback clock (src/sync.ts) on its messages, as Hearth's window would.
 *
 *   npx vite-node scripts/test-host.ts -- <test_host binary> <video.mp4> <seconds>
 *
 * Prints "HEARTH_INVITE <invite>" once the room is open, then a line whenever the
 * video's state changes ("STATE playing 12.3 / 90 waiting=false members=Riya").
 */
import { spawn } from "node:child_process";
import readline from "node:readline";

// sync.ts runs its timers on `window`.
(globalThis as unknown as { window: typeof globalThis }).window = globalThis;
const { SyncController } = await import("../src/sync");

type Member = { id: string; name: string; host: boolean; online: boolean; reconnecting: boolean };

const [bin, video, seconds] = process.argv.slice(2).filter((a) => a !== "--");
const host = spawn(bin, [video, seconds], { stdio: ["pipe", "pipe", "inherit"] });
host.on("exit", (code) => {
  console.log(`test host stopped (${code})`);
  process.exit(code ?? 1);
});

let guests: { id: string; name: string; online: boolean; away?: boolean }[] = [];
const listeners = new Set<(m: never) => void>();
const ctrl = new SyncController("host", "Abhinav", () => guests, {
  send: async (msg) => host.stdin.write(JSON.stringify(msg) + "\n"),
  listen: async (cb) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
});
ctrl.start();

readline.createInterface({ input: host.stdout }).on("line", (line) => {
  let m: { invite?: string; sync?: never; members?: Member[] };
  try {
    m = JSON.parse(line);
  } catch {
    return console.log(line);
  }
  if (m.invite) console.log(`HEARTH_INVITE ${m.invite}`);
  else if (m.sync) listeners.forEach((cb) => cb(m.sync as never));
  else if (m.members)
    guests = m.members.filter((g) => !g.host).map((g) => ({ id: g.id, name: g.name, online: g.online, away: g.reconnecting }));
});

let last = "";
setInterval(() => {
  const lines = ctrl.state.videos.map((v) => {
    const names = v.members.map((id) => guests.find((g) => g.id === id)?.name ?? (id || "Abhinav")).join(",");
    return `STATE ${v.playing ? "playing" : "paused"} ${ctrl.target(v).toFixed(1)} / ${v.duration.toFixed(0)} waiting=${v.waiting} members=${names}`;
  });
  const now = lines.join("\n") || "STATE nothing on";
  // Positions move every second while playing: print those, and any other change.
  if (now !== last) console.log(now);
  last = now;
}, 1000);
