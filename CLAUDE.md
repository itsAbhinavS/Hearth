# Hearth

Hearth is for friends and family in different places to watch videos (movies, shows, clips, anything) in sync, with voice chat. Two parts: **Hearth Server**, the desktop app for Windows, macOS and Linux (one person runs it and shares its token), and **Hearth web** in the browser (everyone joins with the token, adds videos from their own computer, and watches). Videos are never uploaded: the owner's browser serves them through the server while people watch. README.md has the full design; this file holds the rules for working on the code.

## Stack

- One React 19 + TypeScript + Vite codebase, two builds. `src/main.tsx` picks the root from `WEB` (`src/platform.ts`, a build-time constant): `npm run build:web` (`vite build --mode web`) is Hearth web (`App.tsx`, to `dist-web/`, served from `/Hearth/` on GitHub Pages: https://itsabhinavs.github.io/Hearth/); the plain build is Hearth Server (`server/ServerApp.tsx`, in the Tauri 2 window). Each bundle must carry only its own screens: never import `@tauri-apps/*` from the web side or the client/ code from the server side. `.github/workflows/web.yml` publishes Hearth web on every push to `main` that touches the UI.
- **Hearth Server** (`src/server/engine.ts`) runs in the app's webview: WebView2 (Windows) and WKWebView (macOS) have WebRTC built in. Linux's WebKitGTK has none, so there `src/server/native-rtc.ts` replaces `RTCPeerConnection` and drives connections in Rust (`src-tauri/src/rtc.rs`, webrtc-rs, compiled on Linux or with `--features native-rtc`; `build.rs` sets `cfg(native_rtc)`). It covers only what the server uses (answering, the three pre-agreed channels, state, buffered amounts); each connection needs its own Tauri `Channel` (Tauri orders messages per channel), mDNS stays off (port 5353 is one per machine) and messages may be 256 KiB (a piece is 64 KiB + 12). Up to `MAX_PEOPLE` (6) browsers, each with one connection straight to the server. It keeps the shared library (`catalog`), relays video pieces (asking the owner, keeping recent ones in a ~384 MB memory cache), relays voice, and hosts the sync clock (`SyncController` as host with `hostWatches` false). A dropped person keeps their seat for 60 s; Leave frees it at once. The Rust side (`src-tauri/src/lib.rs`) only has the updater, `server_state` (keeps the computer awake while on; holds updates while anyone is connected), `take_resume` (restart the server after an update), `open_web` and the test switch (`test_mode` / `test_report`, on only with `HEARTH_TEST_REPORT`). What differs per system is in `src-tauri/src/system.rs`: keeping awake (Windows `SetThreadExecutionState`, macOS `caffeinate`, Linux `systemd-inhibit`), opening a link, and installing an update. `tauri.conf.json`'s `additionalBrowserArgs` (WebView2 only) keep the server at full speed when minimised and show its local addresses (no mDNS); keep Tauri's default `--disable-features` list in it. `tauri.macos.conf.json` and `tauri.linux.conf.json` replace the window (whole, since arrays aren't merged) and bundle targets; `Info.plist` turns off App Nap.
- **Finding the server**: the token (`hearth-` + 32 base32 letters, `src/shared/token.ts`) gives a relay topic and an AES-GCM key. Offers and answers go through public MQTT relays over WebSockets (`src/shared/mqtt.ts`, `signal.ts`), always sealed with that key. Never send anything unsealed through a relay, and never anything but the first hello.
- **Wire protocol**: `src/shared/protocol.ts` (bump `PROTOCOL` for incompatible changes). Three pre-negotiated data channels (`src/shared/rtc.ts`): ctl (JSON `ToServer` / `ToClient`), bulk (64 KiB pieces with a 12-byte header) and voice (unreliable). Everything from the other side goes through the `clean*` checks there.
- **Hearth web's side**: `src/client/client.ts` (joining, reconnecting with the same id and secret from sessionStorage, fetching pieces with read-ahead, serving your own videos when the server asks), `local.ts` (your videos in IndexedDB with file handles where the browser has them; thumbnails and length read in the browser; unplayable files refused), `stream.ts` + `public/sw.js` (the service worker answers the player's range requests for `/Hearth/stream/<id>` from the client). `src/api.ts` is what the screens use.
- **Sync**: `src/sync.ts`. Every video someone is watching is its own sub-room with its own state, members and invited people; several can be on at once. Membership comes from each person's status (`watching`), never from a one-off message. The host's state numbers start from its clock so a restarted server is never taken for old news. "Ready ahead" counts the player's buffer and the pieces the tab holds (`client.ahead`). Any change to joining, leaving or sync must keep `src/sync.test.ts` passing.
- **Notices**: one at a time. Someone watching nothing gets a single "<names> are watching <video>. Watch together?" that updates as people come and go; a card someone is watching shows the eye (`card-eye`) with how many and who on hover.
- **Voice**: mic captured with echo cancellation, noise suppression and auto gain, Opus via WebCodecs (`src/voice.ts`), sent on the voice channel; the server relays it to everyone else. Voice heals itself: a mic that's on but sends nothing for 1.5 s is reopened, and a frame far behind the last one is a rejoiner's new stream.
- **Avatars**: DiceBear (`@dicebear/core/lite` + `@dicebear/styles`), only Bears, Cats, Dogs, Jonna Kids and Sprouts (CC0), drawn in `src/avatar.ts`. Saved and sent as `"style:seed"`; `""` is the first letter. The server only accepts that list (`cleanAvatar` in `protocol.ts`).
- **Updates**: Hearth Server updates itself on all three systems (`src-tauri/src/update.rs`, `Config::auto`, ed25519 via `ed25519-dalek`). `latest.json` keeps the Windows installer at the top level (every copy since 0.2.0 reads that) and the others under `platforms` ("macos": `Hearth.app` as `.app.tar.gz`, swapped in place; "linux-x86_64": the AppImage, replaced). Never change the top-level format. Opening it never waits for a check: it checks `latest.json` on the newest GitHub release a minute after launch and every 30 minutes, downloads a newer signed version by itself (progress in `UpdateProgress.tsx`) and installs it once nobody is connected. Never add a step that asks the user. Debug builds skip the check unless `HEARTH_UPDATE_URL` (and `HEARTH_UPDATE_KEY`, `HEARTH_UPDATE_RETRY_SECS`, `HEARTH_UPDATE_FIRST_SECS`, `HEARTH_UPDATE_DRY_RUN`) point at a test server. Keep `tests/update.rs` passing.
- **Font**: Inter, bundled through `@fontsource-variable/inter`. Nothing loads from a CDN.
- The first peer-to-peer version (iroh, ffmpeg import, downloads to disk) is in git history up to v0.2.0.

## Icons: Phosphor only, Fill weight only

- Get every icon from **Phosphor Icons**: https://github.com/phosphor-icons/homepage (MIT, free for commercial use). The site is https://phosphoricons.com.
  - In code, use the npm package that site uses: `@phosphor-icons/react`.
- Always use the **fill** weight. Never use thin, light, regular, bold or duotone.
- Import icons only from `src/icons.ts`, never straight from the package. To use a new icon, add it to the export list in `src/icons.ts` first.
- `src/main.tsx` wraps the app in an `IconContext` with `weight: "fill"`, size `1.15em` and `currentColor`, so icons take on the text size and colour around them. Don't pass `weight` to individual icons.
- No emoji or Unicode symbols used as icons (▶, ❚❚, ⛶, 🎙️ and so on).
- Two things aren't Phosphor. One is Hearth's own heart shield (vector in `src-tauri/app-icon.svg`, traced from `app-icon.png`), drawn beside the wordmark by `src/components/Logo.tsx`. Use `<Logo />` wherever the name appears.
- The other is the three window buttons in `WindowControls.tsx`. They copy Windows' hairline minimize / maximize / restore / close glyphs, which Phosphor's fill weight can't draw.
- The app icon (exe, taskbar, Start menu, installer) is `src-tauri/app-icon.png` (1024 px): the red heart shield with a soft red glow on a dark rounded tile. After changing it run `npx tauri icon src-tauri/app-icon.png`, delete the `icons/android` and `icons/ios` folders it adds (Hearth is desktop only), and `touch src-tauri/build.rs` before building, or Cargo keeps the old icon inside `hearth.exe`.
- To find an icon, search phosphoricons.com and use its PascalCase name, e.g. `Play`, `Microphone`, `ArrowsOutSimple`.

## Wording

- Hearth is for **friends and family**. Never write "partner" (or couple / lover) in UI text, comments or docs: use the person's name, or "friends and family".
- Hearth plays **any video**, not only movies. Say "video", "clip" or "library" in UI text, comments and docs ("My videos", "Drop a video or clip here"). `MovieInfo` and `movieId` are code names and stay.

## Look

Netflix-like dark theme: background `#141414`, red `#e50914`, all colours as CSS variables in `src/styles.css`. Plain CSS, no UI framework.

- **Hearth Server has no native title bar on Windows and Linux.** The window has `decorations: false`. On macOS it keeps the traffic lights (`titleBarStyle: Overlay`, `trafficLightPosition`), `WindowControls` draws nothing and `html.os-mac` moves the logo right (`OS` in `src/platform.ts`, set as a class in `main.tsx`). Minimize, maximize/restore and close are `src/components/WindowControls.tsx`, shaped like Windows' own caption buttons: flat 46 x 32 px buttons flush with the top-right corner, 10 px hairline glyphs, a light grey hover and a red (`#e81123`) hover for close. Its bar keeps `--controls-w` free on the right and is marked `data-tauri-drag-region`, so the window can be dragged. Keep the server screen simple: start, status, token, link. Don't add features or extra information to it.
- **Hearth web** must fit phones, tablets and computers (`html.web` rules at the end of `styles.css`; `--controls-w` is 0 there).
- Spacing: `--gutter` is the one left/right margin, shared by the bar, hero, rows and player. `--bar-h` is the top bar height.

## Commands (Git Bash)

```
export PATH="$HOME/.cargo/bin:$PATH"
npm run tauri dev                      # Hearth Server in its window
npx vite --mode web                    # Hearth web at http://localhost:1420/Hearth/
npx tsc --noEmit                       # type-check
npm test                               # sync under bad networks + shared protocol (FUZZ_SEEDS=300 for more)
npm run build:web && npm run preview:web   # Hearth web as GitHub Pages serves it, :4173/Hearth/
npm run tauri build                    # installer in src-tauri/target/release/bundle/nsis/
cd src-tauri && cargo test --test update   # the automatic updater (~10 s)
node scripts/e2e.mjs --app src-tauri/target/debug/hearth.exe --video <mp4>   # a built app, two people in Chrome (serve Hearth web on :4173 first)
npx tauri build --debug --no-bundle --features native-rtc   # then HEARTH_NATIVE_RTC=1 tries the Linux WebRTC path on Windows
node scripts/release.mjs sign "notes"  # sign a release: release/latest.json + every system's files to upload
```

- Testing several people on one PC: the server screen also runs in a browser tab (`npm run build`, then `npx vite preview --port 4174`). Open Hearth web on different addresses (`localhost`, `127.0.0.1`, `<name>.localhost`) so each tab has its own storage, i.e. its own person.
- `HEARTH_DATA_DIR`: Hearth Server's data folder (default `%APPDATA%/Hearth`, `~/Library/Application Support/Hearth`, `~/.local/share/Hearth`; updates and the resume marker).
- Mac and Linux can't be run on this PC: push the branch and read the **Desktop** workflow (`.github/workflows/desktop.yml`), which builds all three and runs `scripts/e2e.mjs` on each with a screenshot artifact. Launch any test browser muted (`--mute-audio`).

## Rules

- Keep files LF (`.gitattributes` sets this). `core.autocrlf` is on for this machine.
- Releases: the version lives in `tauri.conf.json`, `Cargo.toml` and `package.json`; bump all three. Build the Windows installer here; take the Mac and Linux files from the Desktop workflow run of the same commit into `release/`. Sign with `scripts/release.mjs` (key in `~/.hearth/update-signing-key.pem`, never in the repo; never put it in CI) and upload `release/latest.json` plus every file it lists to a GitHub release tagged `v<version>`. Publishing a release updates every copy by itself within about 30 minutes, so only do it when the owner asks. The README's download links name each file (`Hearth_<version>_x64-setup.exe`, `_universal.dmg`, `_amd64.AppImage`), so update them with every release.
- Git: use git-flow branches. `main` is for stable versions, `develop` is the working branch, and each piece of work goes on a `feature/*` branch that's fast-forward merged into develop. Write commit messages in the owner's plain style, with no AI co-author lines. Push finished, logical commits at a reasonable pace (no fixed daily cap).

## graphify

Hearth has a code knowledge graph in `graphify-out/`, made by [graphify](https://github.com/Graphify-Labs/graphify). It's built from the code only, with tree-sitter on this machine: no API key, nothing uploaded. `graphify-out/` is gitignored. Git hooks rebuild it after every commit, checkout, merge and rebase. The `/graphify` skill is in `.claude/skills/graphify/`. `.claude/settings.json` has hooks that remind Claude to use the graph before searching or reading files.

Rules:
- When `graphify-out/graph.json` exists, use the graph before your first grep, search or source-file read for a question about the code. Put this rule in every subagent prompt that explores code.
  - For a precise lookup, run a terse `file:line` command: `graphify def NAME`, `graphify callers NAME` / `graphify callees NAME` (add `--depth 3` for callers of callers), `graphify chain FROM TO`, `graphify importers FILE`, `graphify tests NAME` or `graphify outline FILE`.
  - Use `graphify query "<question>" --budget 800` for a broad question about how a feature spans files.
  - Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for one concept.
  - Read raw files only for the lines these commands point to.
- ripgrep isn't installed on this machine, so `graphify callers` can miss call sites. Confirm one with a targeted grep before deleting or renaming anything.
- **The UI and the Rust core aren't linked in the graph.**
  - UI → Rust: only Hearth Server calls Rust, through `src/server/native.ts`, as `invoke("snake_case")`. To go from a call such as `native.serverState` to the Rust side, run `graphify def server_state`; every `#[tauri::command]` is in `src-tauri/src/lib.rs`.
  - Rust → UI: events go from `emit("event-name")` in Rust to `on("event-name")` in the UI. Grep for the event-name string.
- Read `graphify-out/GRAPH_REPORT.md` only for a broad architecture review, or when query/path/explain don't give enough context.
- After changing code, run `graphify update .` (about 5 s, no API cost). If `graphify-out/` is missing, e.g. in a fresh clone, build it:
  ```
  uv tool install graphifyy
  GRAPHIFY_BACKEND=none graphify extract . --code-only --cargo && graphify cluster-only . --no-label
  ```
- Never run `graphify extract` without `--code-only`: it would send the README and docs to an LLM. Never add the hosted graphify MCP or Graphify Cloud, which upload the code.
- Skill: `/graphify` runs the graphify skill in `.claude/skills/graphify/SKILL.md`.
