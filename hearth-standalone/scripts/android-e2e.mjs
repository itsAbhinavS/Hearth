// Uses the Android app on an emulator the way a friend would, over adb: pick a name,
// Join with the invite, open the host's video, start it, and check it really plays.
// The host is scripts/test-host.ts on the same machine; its log says what the room's
// clock sees. Screenshots go to e2e-android/. Run by .github/workflows/standalone.yml.
//
//   node scripts/android-e2e.mjs <app.apk> <invite> <host.log>
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const PKG = "com.abhinavsatheesh.hearth.standalone";
const [apk, invite, hostLog] = process.argv.slice(2);
const OUT = "e2e-android";
fs.mkdirSync(OUT, { recursive: true });

const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", maxBuffer: 1 << 26 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

let shots = 0;
function shot(name) {
  const png = execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1 << 26 });
  const file = `${OUT}/${String(++shots).padStart(2, "0")}-${name}.png`;
  fs.writeFileSync(file, png);
  log(`screenshot ${file}`);
}

/** Every element on screen, from uiautomator (the WebView's page included). */
function screen() {
  try {
    adb("shell", "uiautomator", "dump", "/sdcard/ui.xml");
    const xml = adb("exec-out", "cat", "/sdcard/ui.xml");
    return [...xml.matchAll(/<node ([^>]*?)\/?>/g)].map(([, attrs]) => {
      const a = Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")]));
      const [x1, y1, x2, y2] = (a.bounds.match(/\d+/g) ?? [0, 0, 0, 0]).map(Number);
      return { text: a.text || a["content-desc"] || "", cls: a.class, x: (x1 + x2) >> 1, y: (y1 + y2) >> 1, w: x2 - x1 };
    });
  } catch {
    return []; // The screen changed mid-dump: try again.
  }
}

async function find(what, pick, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const hits = screen().filter(pick);
    if (hits.length) return hits;
    await sleep(1000);
  }
  shot(`missing-${what.replace(/\W+/g, "-")}`);
  console.log(screen().filter((n) => n.text).map((n) => `  ${n.cls} "${n.text}"`).join("\n"));
  throw new Error(`Never saw ${what}`);
}
const text = (s) => (n) => n.text.trim() === s;
const has = (s) => (n) => n.text.includes(s);
const tap = (n) => adb("shell", "input", "tap", String(n.x), String(n.y));
/** The on-screen keyboard covers the page's buttons: close it before tapping one. */
async function hideKeyboard() {
  if (/mInputShown=true/.test(adb("shell", "dumpsys", "input_method"))) {
    adb("shell", "input", "keyevent", "KEYCODE_BACK");
    await sleep(800);
  }
}
async function tapText(label, pick = text(label), last = false) {
  await hideKeyboard();
  const hits = await find(label, pick);
  tap(last ? hits[hits.length - 1] : hits[0]);
  log(`tapped "${label}"`);
}

// The emulator's network comes up some time after it boots: wait for it, so a test
// machine without internet fails here, clearly, and not as "couldn't reach the host".
const sh = (cmd) => {
  try {
    return adb("shell", cmd).trim();
  } catch (err) {
    return `failed: ${String(err.stderr || err.stdout || err.message).trim().slice(0, 300)}`;
  }
};
function network() {
  for (const cmd of [
    "settings get global airplane_mode_on",
    "dumpsys connectivity | grep -iE 'Active default network|NetworkAgentInfo' | head -4",
    "ip route; ip -4 addr | grep inet",
    "getprop | grep -iE 'dns|net\\.' | head -8",
    "(echo | toybox nc -w 4 1.1.1.1 443 && echo tcp-to-1.1.1.1-ok) 2>&1 | tail -1",
    "(echo | toybox nc -w 4 10.0.2.2 22 && echo tcp-to-host-ok) 2>&1 | tail -1",
  ]) log(`$ ${cmd}\n${sh(cmd)}`);
}
// The emulator often starts with Wi-Fi off, and its DNS is flaky on GitHub's machines:
// Wi-Fi only, plain DNS (no Private DNS probing), and Wi-Fi restarted while lookups fail.
sh("settings put global private_dns_mode off");
sh("svc data disable");
sh("svc wifi enable");
{
  const end = Date.now() + 240_000;
  let online = false;
  let next = 0;
  while (!online && Date.now() < end) {
    try {
      // A real connection out, not a name lookup: Android's own resolver is the flaky
      // part on the emulator, and Hearth's networking (iroh) has its own DNS client
      // with public fallback servers.
      adb("shell", "echo | toybox nc -w 4 1.1.1.1 443");
      online = true;
      log(`system DNS: ${sh("ping -c 1 -W 3 dns.iroh.link 2>&1 | head -1")}`);
    } catch {
      if (Date.now() > next) {
        network();
        if (next) {
          sh("svc wifi disable");
          await sleep(2000);
          sh("svc wifi enable");
          log("restarted Wi-Fi");
        }
        next = Date.now() + 30_000;
      }
      await sleep(3000);
    }
  }
  if (!online) throw new Error("The emulator has no internet: a test machine problem, not Hearth");
  log("the emulator is online");
}
process.on("exit", (code) => {
  if (code === 0) return;
  try {
    const pid = adb("shell", "pidof", PKG).trim();
    const lines = adb("logcat", "-d", "-v", "brief", ...(pid ? ["--pid", pid] : [])).split("\n");
    fs.writeFileSync(`${OUT}/logcat.txt`, lines.join("\n"));
    console.log(lines.filter((l) => /hearth|rust|tauri|iroh|error|chromium/i.test(l)).slice(-60).join("\n"));
  } catch {}
});

// Fresh install, with the microphone already allowed (-g), so no prompt covers the page.
adb("install", "-r", "-g", apk);
adb("shell", "am", "start", "-n", `${PKG}/.MainActivity`);
log("started Hearth");

await tapText("Get started", text("Get started"), false);
const [name] = await find("the name box", (n) => n.cls === "android.widget.EditText");
tap(name);
adb("shell", "input", "text", "Riya");
await sleep(500);
shot("name");
await tapText("Continue");

await find("Home", has("Join with the invite"));
shot("home");
await tapText("Join");
const [box] = await find("the invite box", (n) => n.cls === "android.widget.EditText");
tap(box);
adb("shell", "input", "text", invite);
await sleep(500);
shot("invite");
// The pop-up's Join is the last "Join" on screen (the Home button is behind it).
await tapText("Join", text("Join"), true);

await find("the room", has("Abhinav's room"), 90_000);
log("in Abhinav's room");
await find("the host's video", has("Northern lights"));
await sleep(1500);
shot("room");

await tapText("Northern lights", has("Northern lights"));
// The host's app isn't watching, so the video waits for it; carry on without.
await tapText("Start without Abhinav", has("Start without"), false);

// The room's clock (on the host) must see it playing with Riya in it, and moving.
const end = Date.now() + 90_000;
let playing = 0;
let moving = false;
while (Date.now() < end && !moving) {
  const states = fs.readFileSync(hostLog, "utf8").split("\n").filter((l) => l.startsWith("STATE playing") && l.includes("waiting=false") && l.includes("Riya"));
  const pos = Number(states.at(-1)?.split(" ")[2] ?? 0);
  if (pos > playing + 4 && playing > 0) {
    log(`playing for everyone, at ${pos.toFixed(1)} s`);
    moving = true;
  }
  if (pos > 0 && !playing) playing = pos;
  await sleep(1000);
}
if (!moving) throw new Error(playing ? "The video started but didn't keep playing" : "The video never played");
await sleep(2000);
shot("playing");
// A tap shows the controls (and doesn't pause). uiautomator can't read a screen
// while a video plays, so this one is checked by its screenshot.
const [w, h] = (adb("shell", "wm", "size").match(/(\d+)x(\d+)/) ?? [0, 1080, 2400]).slice(1).map(Number);
adb("shell", "input", "tap", String(w >> 1), String(h >> 1));
await sleep(800);
shot("controls");
log("all passed");
