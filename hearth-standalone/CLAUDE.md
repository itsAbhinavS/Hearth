# Hearth Standalone

The original Hearth (up to v0.2.0), restored as its own app: a Windows desktop app for friends and family in different places to watch videos (movies, shows, clips, anything) from the host's own computer in sync, with voice chat. No server: the host's PC is the host. README.md has the full design; this file holds the rules for working on this folder's code. Shared rules (icons, wording, git, graphify) are in ../CLAUDE.md.

## Stack

- Tauri 2 desktop app: Rust core in `src-tauri/`, React 19 + TypeScript + Vite UI in `src/`
- P2P: iroh (QUIC) with the ALPN `hearth/1`, on iroh's N0 preset: when a direct connection fails (phone hotspots, mobile data) traffic goes through n0's public relays, which is why this app connects where Hearth Server's direct WebRTC can't. A room is the host plus up to 4 guests (`MAX_PEOPLE` = 5 in `net.rs`), each guest connected to the host only; the host relays sync, mic state and voice. The host shares an invite (`src-tauri/src/invite.rs`): its endpoint ID plus a random room secret. The guest dials that ID directly.
- Failures: see the header of `src-tauri/src/net.rs` (pings, reconnecting guests, kept seat, the `epoch` that stops stale tasks). Any change to joining, leaving or sync must keep `tests/scenarios.rs` and `src/sync.test.ts` passing.
- Identity and trust: one permanent ed25519 key per install (`identity.key`, `src-tauri/src/partners.rs`). Remembered friends and family are in `partners.json`. A second ALPN, `hearth/presence/1`, reports online / hosting status, and only to trusted devices.
- Videos: converted with ffmpeg to H.264/AAC MP4 with faststart. A video's ID is the BLAKE3 hash of the file. Files are split into 1 MiB chunks, each with its own hash.
- Adding and deleting: a picked or dropped video first goes through the upload pop-up (`UploadModal.tsx`, `library_preview`); `library_import` takes the name typed there. `library_delete` (`Net::delete_video`) stops a download of it and removes this computer's copy only; a guest can download it again while the host has it. Video names never wrap: `.clip` in CSS, `shortTitle()` inside sentences.
- Unused videos: each video folder has an `opened` file (unix seconds). Playing it (`stream.rs`) or serving its chunks to the room (`net.rs`) calls `Library::touch`. `remove_unused_videos` in `lib.rs` deletes videos not opened for `UNUSED_DAYS` (28) and emits `library-expired`; `HEARTH_UNUSED_SECS` / `HEARTH_UNUSED_FIRST_SECS` shorten it for testing.
- Downloads use Hearth's own chunk protocol (`src-tauri/src/net.rs`), fetching the chunks at the playhead first. Playback goes through a local axum range server (`src-tauri/src/stream.rs`).
- Sync: the host holds the playback state (`src/sync.ts`). Every video someone is watching is its own sub-room with its own state, members and invited people; several can be on at once. Membership comes from each person's status (`watching`), never from a one-off message. Voice stays room-wide.
- Voice: the mic is captured in the WebView with echo cancellation, noise suppression and auto gain. It's encoded to Opus with WebCodecs and sent as QUIC datagrams (`src/voice.ts`). Voice heals itself: a mic that's on but sends nothing for 1.5 s is reopened, and a frame far behind the last one is a rejoiner's new stream, not a late frame. Hearth's window allows the mic itself (`allow_microphone` in `lib.rs`), so WebView2's prompt never shows. `tests/scenarios.rs` checks voice after reconnects and rejoins.
- Avatars: DiceBear (`@dicebear/core` + `@dicebear/styles`), only Bears, Cats, Dogs, Jonna Kids and Sprouts (CC0), drawn locally in `src/avatar.ts`. Saved and sent as `"style:seed"`; `""` is the first letter. The Rust side only accepts that list (`clean_avatar` in `net.rs`), so add a style in both places.
- Updates: automatic (`src-tauri/src/update.rs`, `Config::auto`). Opening Hearth never waits for a check: it checks its own `hearth-standalone/latest.json` on main (`MANIFEST_URL`; the newest GitHub release is Hearth Server's and must never be installed by this app) a minute after launch and every 30 minutes, downloads a newer signed version by itself (progress in `UpdateProgress.tsx`, a corner card, hidden in the player) and installs it, except while the person is in a room (`Net::in_room` → `Phase::Ready`, installs when they leave). Never add a step that asks the user. Debug builds skip the check unless `HEARTH_UPDATE_URL` (and `HEARTH_UPDATE_KEY`, `HEARTH_UPDATE_RETRY_SECS`, `HEARTH_UPDATE_FIRST_SECS`, `HEARTH_UPDATE_DRY_RUN`) point at a test server. Keep `tests/update.rs` passing.
- Font: Inter, bundled through `@fontsource-variable/inter`. The app loads nothing from a CDN.
- Web preview: `npm run build:web` still builds the same UI with `src/web/tauri-shim.ts` (`WEB` true: Host, Join and adding videos switched off), but it is no longer published: GitHub Pages serves Hearth web from hearth-server-web. Desktop-only UI must still check `WEB`.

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

- `HEARTH_DATA_DIR`: data folder (default `%APPDATA%/Hearth Standalone`, apart from Hearth Server's `%APPDATA%/Hearth`). Use two different folders to run two copies on one PC.
- `HEARTH_THROTTLE_KBPS`: slows the host's upload, to test the loading screen.

## Rules

- Releases: the version lives in `tauri.conf.json`, `Cargo.toml` and `package.json`; bump all three. Sign with `scripts/release.mjs` (key in `~/.hearth/update-signing-key.pem`, never in the repo; the same key as Hearth Server). Upload the installer (`Hearth-Standalone_<version>_x64-setup.exe`) to a GitHub release tagged `standalone-v<version>` that is NOT marked latest, then commit `release/latest.json` as `hearth-standalone/latest.json` on main. That commit updates every copy by itself within about 30 minutes, so only do it when the owner asks.
- ffmpeg isn't bundled. The app finds it next to the exe, on PATH, or in a winget install, and offers a one-click winget install. Only the host needs it.
