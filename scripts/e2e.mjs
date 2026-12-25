// End-to-end test of a built Hearth Server with two people in Chrome.
//
//   node scripts/e2e.mjs --app <Hearth Server executable> --video <mp4>
//        [--web http://localhost:4173/Hearth/] [--chrome <path>] [--shot <png>]
//
// Starts the app with HEARTH_TEST_REPORT set (it starts its server by itself and
// writes its token and numbers there), opens two muted headless Chromes as Meera and
// Riya on Hearth web (`npm run build:web && npm run preview:web` for a local copy),
// and checks: both join with the token, Meera adds a video, Riya sees it and it
// plays streamed through the server, they play in sync, pause and skip carry over.
// --shot saves a screenshot of the whole screen with the app open (macOS and Linux
// with xvfb, Windows). Exits 1 if anything fails. CI runs it on all three systems
// (.github/workflows/desktop.yml).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const APP = arg("app");
const VIDEO = arg("video") && resolve(arg("video"));
const WEB = arg("web", "http://localhost:4173/Hearth/");
const SHOT = arg("shot");
if (!APP || !VIDEO) {
  console.error("usage: node scripts/e2e.mjs --app <Hearth Server> --video <mp4> [--web url] [--chrome path] [--shot png]");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = mkdtempSync(join(tmpdir(), "hearth-e2e-"));
const children = [];
let failed = 0;
const ok = (what, pass) => {
  console.log(`${pass ? "PASS" : "FAIL"} ${what}`);
  if (!pass) failed++;
};

function findChrome() {
  const given = arg("chrome") ?? process.env.CHROME_PATH;
  const candidates = given
    ? [given]
    : process.platform === "win32"
      ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  const found = candidates.find((c) => existsSync(c));
  if (!found) throw new Error("no Chrome found; pass --chrome");
  return found;
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let n = 0;
  const wait = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && wait.has(m.id)) {
      wait.get(m.id)(m);
      wait.delete(m.id);
    }
  };
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  const send = (method, params = {}) =>
    new Promise((r) => {
      const id = ++n;
      wait.set(id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const js = async (code) => {
    const r = await send("Runtime.evaluate", { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "eval failed");
    return r.result?.result?.value;
  };
  const until = async (code, ms = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = await js(code).catch(() => null);
      if (v) return v;
      await sleep(250);
    }
    throw new Error(`timed out: ${code.slice(0, 100)}`);
  };
  return { send, js, until };
}

/** A muted headless Chrome with its own profile: one person. */
async function person(port) {
  const chrome = findChrome();
  const p = spawn(
    chrome,
    [
      "--headless=new",
      "--mute-audio",
      "--no-first-run",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      `--user-data-dir=${join(tmp, `chrome-${port}`)}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  children.push(p);
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/version`);
      break;
    } catch {
      await sleep(500);
    }
  }
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?${WEB}`, { method: "PUT" })).json();
  const c = await connect(t.webSocketDebuggerUrl);
  await c.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  return c;
}

const setInput = (sel, v, proto = "HTMLInputElement") =>
  `const i=document.querySelector('${sel}'); Object.getOwnPropertyDescriptor(${proto}.prototype,'value').set.call(i,${JSON.stringify(v)}); i.dispatchEvent(new Event('input',{bubbles:true}));`;

async function firstVisit(p, name) {
  await p.until("return !!document.querySelector('.intro .btn.red')");
  await p.js("document.querySelector('.intro .btn.red').click()");
  await p.until("return !!document.querySelector('.welcome-card input')");
  await p.js(setInput(".welcome-card input", name));
  await sleep(200);
  await p.js("document.querySelector('.welcome-card .btn.red').click()");
  await p.until("return !!document.querySelector('.hero-actions .btn')");
}

async function joinServer(p, token) {
  const t0 = Date.now();
  await p.js("document.querySelector('.hero-actions .btn').click()");
  await p.until("return !!document.querySelector('.modal textarea')");
  await p.js(setInput(".modal textarea", token, "HTMLTextAreaElement"));
  await sleep(150);
  await p.js("document.querySelector('.modal .btn.red').click()");
  await p.until("return /you're in/.test(document.body.innerText)", 60000);
  return (Date.now() - t0) / 1000;
}

function report() {
  try {
    return JSON.parse(readFileSync(join(tmp, "report.json"), "utf8"));
  } catch {
    return null;
  }
}

function screenshot(file) {
  const r =
    process.platform === "darwin"
      ? spawnSync("screencapture", ["-x", file])
      : process.platform === "win32"
        ? spawnSync("powershell", [
            "-NoProfile",
            "-Command",
            `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save('${file}')`,
          ])
        : spawnSync("import", ["-window", "root", file]);
  ok(`screenshot saved (${file})`, r.status === 0 && existsSync(file));
}

async function main() {
  // The app, with its own data folder and the test switch on.
  const app = spawn(APP, [], {
    // Its own data and (on Windows) WebView2 folders, so nothing of an installed copy is touched.
    env: { ...process.env, HEARTH_TEST_REPORT: join(tmp, "report.json"), HEARTH_DATA_DIR: join(tmp, "data"), WEBVIEW2_USER_DATA_FOLDER: join(tmp, "webview") },
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(app);
  let r = null;
  for (let i = 0; i < 120 && !(r?.token && r.status?.phase === "live"); i++) {
    await sleep(500);
    r = report();
  }
  ok(`Hearth Server starts and its server is on (${r?.status?.phase ?? "no report"})`, r?.status?.phase === "live");
  if (!r?.token) throw new Error("no token from the app");
  const token = r.token;

  const meera = await person(9301);
  const riya = await person(9302);
  people = [["Meera", meera], ["Riya", riya]];
  await firstVisit(meera, "Meera");
  await firstVisit(riya, "Riya");

  for (const type of ["dragEnter", "dragOver", "drop"])
    await meera.send("Input.dispatchDragEvent", { type, x: 300, y: 500, data: { items: [], files: [VIDEO], dragOperationsMask: 1 } });
  await meera.until("return !!document.querySelector('.upload-modal')", 20000);
  // The pop-up reads the video's picture and length first.
  await meera.until("return !!document.querySelector('.upload-modal img, .upload-modal video, .upload-modal canvas')", 20000).catch(() => null);
  await meera.js(setInput(".upload-name input", "Northern Lights"));
  await sleep(300);
  await meera.until("const b=document.querySelector('.upload-modal .btn.red'); return b && !b.disabled", 20000);
  await meera.js("document.querySelector('.upload-modal .btn.red').click()");
  ok("Meera adds a video", !!(await meera.until("return [...document.querySelectorAll('.card')].some(c=>/Northern Lights/.test(c.innerText))", 20000)));

  ok(`Meera joins with the token (${(await joinServer(meera, token)).toFixed(1)} s)`, true);
  ok(`Riya joins with the token (${(await joinServer(riya, token)).toFixed(1)} s)`, true);
  await sleep(1500);
  ok(`the server counts 2 people (${report()?.status?.people})`, report()?.status?.people === 2);
  ok(
    "Riya sees Meera's video",
    !!(await riya.until("return [...document.querySelectorAll('.card')].some(c=>/Northern Lights/.test(c.innerText) && /Meera's/.test(c.innerText))", 20000)),
  );

  // Riya watches; Meera is told and joins her.
  await riya.js("[...document.querySelectorAll('.card')].find(c=>/Northern Lights/.test(c.innerText)).click()");
  ok("Meera gets the 'watching' notice", !!(await meera.until("return /watching Northern Lights/.test(document.querySelector('.toast')?.innerText ?? '')", 20000)));
  let t = 0;
  for (let i = 0; i < 120 && t < 4; i++) {
    await riya.js("[...document.querySelectorAll('button')].find(b=>/Start without/.test(b.innerText))?.click()");
    t = await riya.js("const v=document.querySelector('video'); return v && !v.paused ? v.currentTime : 0");
    await sleep(500);
  }
  ok(`Riya's video plays, streamed through the server (at ${t.toFixed(1)} s)`, t >= 4);
  const sent = report()?.status?.sent ?? 0;
  ok(`the server passed the video on (${(sent / 1e6).toFixed(1)} MB sent)`, sent > 1e6);

  await meera.js("[...document.querySelectorAll('.toast button')].find(b=>/Watch together/.test(b.innerText))?.click()");
  const both = async () => {
    const a = await meera.js("const v=document.querySelector('video'); return v ? [v.currentTime, Date.now(), v.paused] : null");
    const b = await riya.js("const v=document.querySelector('video'); return v ? [v.currentTime, Date.now(), v.paused] : null");
    return { a, b, gap: a && b ? Math.abs(a[0] + (b[1] - a[1]) / 1000 - b[0]) : 99 };
  };
  let s;
  for (let i = 0; i < 80; i++) {
    s = await both();
    if (s.a && s.b && !s.a[2] && !s.b[2] && s.gap < 0.5) break;
    await sleep(500);
  }
  ok(`both play in sync (${(s.gap * 1000).toFixed(0)} ms apart)`, s.a && !s.a[2] && !s.b[2] && s.gap < 0.5);
  if (SHOT) screenshot(resolve(SHOT));

  const playPause = "[...document.querySelectorAll('.player button')].find(b=>/Play \\/ pause/.test(b.title)).click()";
  await riya.js(playPause);
  await sleep(2500);
  s = await both();
  ok("Riya pauses: paused for both", s.a?.[2] === true && s.b?.[2] === true);
  const before = s.b[0];
  await meera.js("[...document.querySelectorAll('.player button')].find(b=>b.title==='Forward 10s').click()");
  await sleep(2500);
  s = await both();
  ok(`Meera skips 10 s: both at ${s.a[0].toFixed(1)} / ${s.b[0].toFixed(1)} s`, s.a[0] > before + 8 && Math.abs(s.a[0] - s.b[0]) < 0.5);
  await meera.js(playPause);
  for (let i = 0; i < 40; i++) {
    s = await both();
    if (!s.a[2] && !s.b[2]) break;
    await sleep(500);
  }
  ok("Meera plays: playing for both", !s.a[2] && !s.b[2]);
}

let people = [];
try {
  await main();
} catch (e) {
  ok(`no errors (${e.message})`, false);
  // What each person and the server see, to tell why.
  for (const [name, p] of people) console.log(`--- ${name}: ${(await p.js("return document.body.innerText").catch(() => "?"))?.replace(/\n+/g, " | ").slice(0, 600)}`);
  console.log(`--- server: ${JSON.stringify(report()?.status ?? null)}`);
  if (SHOT) screenshot(resolve(SHOT));
}
for (const c of children) c.kill();
await sleep(1000);
rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
