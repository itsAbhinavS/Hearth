# Hearth

Desktop app for friends and family in different places to watch videos (movies, shows, clips, anything) from the host's own computer in sync, with voice chat. No server: the host's PC is the host. README.md has the full design; this file holds the rules for working on the code.

## Stack

- Tauri 2 desktop app: Rust core in `src-tauri/`, React 19 + TypeScript + Vite UI in `src/`
- P2P: iroh (QUIC) with the ALPN `hearth/1`. A room is the host plus up to 4 guests (`MAX_PEOPLE` = 5 in `net.rs`), each guest connected to the host only; the host relays sync, mic state and voice. The host shares an invite (`src-tauri/src/invite.rs`): its endpoint ID plus a random room secret. The guest dials that ID directly.
- Failures: see the header of `src-tauri/src/net.rs` (pings, reconnecting guests, kept seat, the `epoch` that stops stale tasks). Any change to joining, leaving or sync must keep `tests/scenarios.rs` and `src/sync.test.ts` passing.
- Identity and trust: one permanent ed25519 key per install (`identity.key`, `src-tauri/src/partners.rs`). Remembered friends and family are in `partners.json`. A second ALPN, `hearth/presence/1`, reports online / hosting status, and only to trusted devices.
- Videos: converted with ffmpeg to H.264/AAC MP4 with faststart. A video's ID is the BLAKE3 hash of the file. Files are split into 1 MiB chunks, each with its own hash.
- Adding and deleting: a picked or dropped video first goes through the upload pop-up (`UploadModal.tsx`, `library_preview`); `library_import` takes the name typed there. `library_delete` (`Net::delete_video`) stops a download of it and removes this computer's copy only; a guest can download it again while the host has it. Video names never wrap: `.clip` in CSS, `shortTitle()` inside sentences.
- Unused videos: each video folder has an `opened` file (unix seconds). Playing it (`stream.rs`) or serving its chunks to the room (`net.rs`) calls `Library::touch`. `remove_unused_videos` in `lib.rs` deletes videos not opened for `UNUSED_DAYS` (28) and emits `library-expired`; `HEARTH_UNUSED_SECS` / `HEARTH_UNUSED_FIRST_SECS` shorten it for testing.
- Downloads use Hearth's own chunk protocol (`src-tauri/src/net.rs`), fetching the chunks at the playhead first. Playback goes through a local axum range server (`src-tauri/src/stream.rs`).
- Sync: the host holds the playback state (`src/sync.ts`). Every video someone is watching is its own sub-room with its own state, members and invited people; several can be on at once. Membership comes from each person's status (`watching`), never from a one-off message. Voice stays room-wide.
- Voice: the mic is captured in the WebView with echo cancellation, noise suppression and auto gain. It's encoded to Opus with WebCodecs and sent as QUIC datagrams (`src/voice.ts`). Voice heals itself: a mic that's on but sends nothing for 1.5 s is reopened, and a frame far behind the last one is a rejoiner's new stream, not a late frame. Hearth's window allows the mic itself (`allow_microphone` in `lib.rs`), so WebView2's prompt never shows. `tests/scenarios.rs` checks voice after reconnects and rejoins.
- Avatars: DiceBear (`@dicebear/core` + `@dicebear/styles`), only Bears, Cats, Dogs, Jonna Kids and Sprouts (CC0), drawn locally in `src/avatar.ts`. Saved and sent as `"style:seed"`; `""` is the first letter. The Rust side only accepts that list (`clean_avatar` in `net.rs`), so add a style in both places.
- Updates: automatic (`src-tauri/src/update.rs`, `Config::auto`). Opening Hearth never waits for a check: it checks `latest.json` on the newest GitHub release a minute after launch and every 30 minutes, downloads a newer signed version by itself (progress in `UpdateProgress.tsx`, a corner card, hidden in the player) and installs it, except while the person is in a room (`Net::in_room` → `Phase::Ready`, installs when they leave). Never add a step that asks the user. Debug builds skip the check unless `HEARTH_UPDATE_URL` (and `HEARTH_UPDATE_KEY`, `HEARTH_UPDATE_RETRY_SECS`, `HEARTH_UPDATE_FIRST_SECS`, `HEARTH_UPDATE_DRY_RUN`) point at a test server. Keep `tests/update.rs` passing.
- Font: Inter, bundled through `@fontsource-variable/inter`. The app loads nothing from a CDN.
- Web version: `npm run build:web` (`vite build --mode web`) builds the same UI for GitHub Pages into `dist-web/`, served from `/Hearth/` (https://itsabhinavs.github.io/Hearth/). In that mode `vite.config.ts` swaps every `@tauri-apps/*` import for `src/web/tauri-shim.ts` (profile in localStorage, empty library, anything else refused) and `WEB` from `src/platform.ts` is true: no window buttons or updater, and Host, Join and adding videos are shown but switched off. Desktop-only UI must check `WEB`. `.github/workflows/web.yml` publishes it on every push to `main` that touches the UI. Web-only CSS sits under `html.web` at the end of `styles.css` and must not change the desktop look.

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

- Hearth is for **friends and family**. Never write "partner" (or couple / lover) in UI text, comments or docs: use the person's name, "guest" / "host" for room roles, or "friends and family" / "remembered people". Code names such as `partners.rs`, `PartnerStatus` and the `partner-presence` event stay as they are.
- Hearth plays **any video**, not only movies. Say "video", "clip" or "library" in UI text, comments and docs ("My library", "Drop a video or clip here"). `MovieInfo`, `movieId` and the `/movie/` route are code names and stay.

## Look

Netflix-like dark theme: background `#141414`, red `#e50914`, all colours as CSS variables in `src/styles.css`. Plain CSS, no UI framework.

- **No native title bar.** The window has `decorations: false`. Minimize, maximize/restore and close are `src/components/WindowControls.tsx`, shaped like Windows' own caption buttons: flat 46 x 32 px buttons flush with the top-right corner, 10 px hairline glyphs, a light grey hover and a red (`#e81123`) hover for close. They show over every screen.
- Any screen with a top bar must keep `--controls-w` free on the right and mark the bar and its empty containers `data-tauri-drag-region`, so the window can be dragged. A screen with no bar uses `<div className="drag-strip" data-tauri-drag-region />`.
- Spacing: `--gutter` is the one left/right margin, shared by the bar, hero, rows and player. `--bar-h` is the top bar height.

## Commands (Git Bash)

```
export PATH="$HOME/.cargo/bin:$PATH"
npm run tauri dev                      # run in development
npx tsc --noEmit                       # type-check the UI
npm test                               # sync under bad networks (FUZZ_SEEDS=300 for more)
cd src-tauri && cargo test --test import   # needs ffmpeg; HEARTH_TEST_VIDEOS=<file>
cd src-tauri && cargo test --test session  # real P2P run over the internet
cd src-tauri && cargo test --test scenarios -- --test-threads 6   # joins, refusals, reconnects (~75 s)
cd src-tauri && cargo test --test resume_download                 # needs HEARTH_TEST_VIDEOS
npm run tauri build                    # installer in src-tauri/target/release/bundle/nsis/
cd src-tauri && cargo test --test update                          # the automatic updater (~10 s)
node scripts/release.mjs sign "notes"  # sign a release: release/latest.json + installer to upload
```

- `HEARTH_DATA_DIR`: data folder (default `%APPDATA%/Hearth`). Use two different folders to run two copies on one PC.
- `HEARTH_THROTTLE_KBPS`: slows the host's upload, to test the loading screen.

## Rules

- Keep files LF (`.gitattributes` sets this). `core.autocrlf` is on for this machine.
- Releases: the version lives in `tauri.conf.json`, `Cargo.toml` and `package.json`; bump all three. Sign with `scripts/release.mjs` (key in `~/.hearth/update-signing-key.pem`, never in the repo) and upload `release/latest.json` plus the installer to a GitHub release tagged `v<version>`. Publishing a release updates every copy by itself within about 30 minutes, so only do it when the owner asks. The README's download links name the installer file (`Hearth_<version>_x64-setup.exe`), so update them with every release.
- ffmpeg isn't bundled. The app finds it next to the exe, on PATH, or in a winget install, and offers a one-click winget install. Only the host needs it.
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
  - UI → Rust: the UI calls Rust only through `src/api.ts`, as `invoke("snake_case")`. To go from a UI call such as `api.voiceSend` to the Rust side, run `graphify def voice_send`; every `#[tauri::command]` is in `src-tauri/src/lib.rs`.
  - Rust → UI: events go from `emit("event-name")` in Rust to `on("event-name")` in the UI. Grep for the event-name string.
- Read `graphify-out/GRAPH_REPORT.md` only for a broad architecture review, or when query/path/explain don't give enough context.
- After changing code, run `graphify update .` (about 5 s, no API cost). If `graphify-out/` is missing, e.g. in a fresh clone, build it:
  ```
  uv tool install graphifyy
  GRAPHIFY_BACKEND=none graphify extract . --code-only --cargo && graphify cluster-only . --no-label
  ```
- Never run `graphify extract` without `--code-only`: it would send the README and docs to an LLM. Never add the hosted graphify MCP or Graphify Cloud, which upload the code.
- Skill: `/graphify` runs the graphify skill in `.claude/skills/graphify/SKILL.md`.
