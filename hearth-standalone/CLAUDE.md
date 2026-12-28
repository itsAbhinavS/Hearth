# Hearth Standalone

The original Hearth (up to v0.2.0), restored as its own app: a Windows desktop app (with an Android app that joins and watches) for friends and family in different places to watch videos (movies, shows, clips, anything) in sync, with voice chat. No server: the host's PC is the host, and every video plays straight from the file of whoever added it (nothing is copied, converted or downloaded). README.md has the full design; this file holds the rules for working on this folder's code. Shared rules (icons, wording, git, graphify) are in ../CLAUDE.md.

## Stack

- Tauri 2 app (Windows; Android in `src-tauri/gen/android`): Rust core in `src-tauri/`, React 19 + TypeScript + Vite UI in `src/`
- P2P: iroh (QUIC) with the ALPN `hearth/1`, on iroh's N0 preset: when a direct connection fails (phone hotspots, mobile data) traffic goes through n0's public relays, which is why this app connects where Hearth Server's direct WebRTC can't. A room is the host plus up to 4 guests (`MAX_PEOPLE` = 5 in `net.rs`), each guest connected to the host only; the host relays sync, mic state and voice. The host shares an invite (`src-tauri/src/invite.rs`): its endpoint ID plus a random room secret. The guest dials that ID directly.
- Failures: see the header of `src-tauri/src/net.rs` (pings, reconnecting guests, kept seat, the `epoch` that stops stale tasks). Any change to joining, leaving or sync must keep `tests/scenarios.rs` and `src/sync.test.ts` passing.
- Identity and trust: one permanent ed25519 key per install (`identity.key`, `src-tauri/src/partners.rs`). Remembered friends and family are in `partners.json`. A second ALPN, `hearth/presence/1`, reports online / hosting status, and only to trusted devices.
- Videos: linked where they are, never copied, converted or downloaded (the owner asked for no disk space taken by videos). `library.rs` keeps `videos.json` (random 64-hex id, title, path, size, duration) and a small poster per video in `posters/`. A file that moved or changed size is `missing`: never served, never shared. Only formats WebView2 plays (MP4 H.264/AAC, WebM) work; the add pop-up checks that.
- Adding: a picked or dropped video goes through `UploadModal.tsx`: `library_preview` gives a one-off `/preview/<token>` URL, the window plays it hidden and muted to read the duration and draw a JPEG poster, then `library_import(path, title, duration, poster)`. Host and guests can both add videos, at home or in a room. `library_delete` (`Net::delete_video`) forgets one of your videos; the file is never touched. Video names never wrap: `.clip` in CSS, `shortTitle()` inside sentences.
- Everyone's videos: a guest sends its own list (`Ctrl::Library`) on join and on every change; the host merges its own and every connected guest's (`room_library`, each with `owner` / `owner_name`) and sends the whole list to the guests. A guest's videos leave the room when they disconnect.
- Streaming (`net.rs`, "videos" section): pieces are 1 MiB. Your own video is read from its file. Anyone else's comes through `Net::chunk`: from the memory cache (`cache.rs`, 384 MB LRU, cleared on leave), else fetched upstream (a guest asks the host; the host asks the owning guest and keeps the pieces it passes on). `Net::watching` keeps `AHEAD` (32) pieces coming ahead of the playhead with 4 workers. Nothing of anyone else's video is ever written to disk; `tests/session.rs` checks every data folder stays small. Playback goes through a local axum range server (`src-tauri/src/stream.rs`).
- Sync: the host holds the playback state (`src/sync.ts`). Every video someone is watching is its own sub-room with its own state, members and invited people; several can be on at once. Membership comes from each person's status (`watching`), never from a one-off message. Voice stays room-wide.
- Voice: the mic is captured in the WebView with echo cancellation, noise suppression and auto gain. It's encoded to Opus with WebCodecs and sent as QUIC datagrams (`src/voice.ts`). Voice heals itself: a mic that's on but sends nothing for 1.5 s is reopened, and a frame far behind the last one is a rejoiner's new stream, not a late frame. Hearth's window allows the mic itself (`allow_microphone` in `lib.rs`), so WebView2's prompt never shows. `tests/scenarios.rs` checks voice after reconnects and rejoins.
- Avatars: DiceBear (`@dicebear/core` + `@dicebear/styles`), only Bears, Cats, Dogs, Jonna Kids and Sprouts (CC0), drawn locally in `src/avatar.ts`. Saved and sent as `"style:seed"`; `""` is the first letter. The Rust side only accepts that list (`clean_avatar` in `net.rs`), so add a style in both places.
- Updates: automatic (`src-tauri/src/update.rs`, `Config::auto`). Opening Hearth never waits for a check: it checks its own `hearth-standalone/latest.json` on main (`MANIFEST_URL`; the newest GitHub release is Hearth Server's and must never be installed by this app) a minute after launch and every 30 minutes, downloads a newer signed version by itself (progress in `UpdateProgress.tsx`, a corner card, hidden in the player) and installs it, except while the person is in a room (`Net::in_room` → `Phase::Ready`, installs when they leave). Never add a step that asks the user. Debug builds skip the check unless `HEARTH_UPDATE_URL` (and `HEARTH_UPDATE_KEY`, `HEARTH_UPDATE_RETRY_SECS`, `HEARTH_UPDATE_FIRST_SECS`, `HEARTH_UPDATE_DRY_RUN`) point at a test server. Keep `tests/update.rs` passing.
- Android: the same app for phones, built only in CI (`android` and `android-e2e` jobs in `.github/workflows/standalone.yml`; no Android SDK on this PC). `PHONE` (`src/platform.ts`, an Android user agent) joins and watches only: no Host, no adding videos, no window buttons, no updater (`start_updater` is off on Android). `scripts/android-setup.mjs` fits `src-tauri/gen/android` (mic, cleartext to 127.0.0.1 only, keep screen on, insets in `MainActivity.kt`): change the activity there, not in the generated file. `android-e2e.mjs` drives the emulator with adb + uiautomator against `scripts/test-host.ts` (`examples/test_host.rs` + the host's `sync.ts` clock under vite-node).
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
cd src-tauri && cargo test --test library  # videos stay where they are
cd src-tauri && cargo test --test session  # real P2P run over the internet; HEARTH_TEST_VIDEOS=<an mp4>
cd src-tauri && cargo test --test scenarios -- --test-threads 6   # joins, refusals, reconnects (~75 s)
npm run tauri build                    # installer in src-tauri/target/release/bundle/nsis/
cd src-tauri && cargo test --test update                          # the automatic updater (~10 s)
node scripts/release.mjs sign "notes"  # sign a release: release/latest.json + installer to upload
```

- `HEARTH_DATA_DIR`: data folder (default `%APPDATA%/Hearth Standalone`, apart from Hearth Server's `%APPDATA%/Hearth`). Use two different folders to run two copies on one PC.
- `HEARTH_THROTTLE_KBPS`: slows the host's upload, to test the loading screen.

## Rules

- Releases: the version lives in `tauri.conf.json`, `Cargo.toml` and `package.json`; bump all three. Sign with `scripts/release.mjs` (key in `~/.hearth/update-signing-key.pem`, never in the repo; the same key as Hearth Server). Upload the installer (`Hearth-Standalone_<version>_x64-setup.exe`) to a GitHub release tagged `standalone-v<version>` that is NOT marked latest, then commit `release/latest.json` as `hearth-standalone/latest.json` on main. That commit updates every copy by itself within about 30 minutes, so only do it when the owner asks.
- Android release: take `hearth-standalone-unsigned.apk` and `apksigner.jar` from the `hearth-standalone-Android` artifact of a green Standalone run, sign it with `java -jar apksigner.jar sign --ks ~/.hearth/android-release.jks --ks-pass file:~/.hearth/android-release.pass --ks-key-alias hearth --out Hearth-Standalone_<version>.apk hearth-standalone-unsigned.apk`, check it with `apksigner verify`, and upload it to the same `standalone-v<version>` release. Never commit the keystore or its password, never put them in CI, and keep a backup: phones only take an update signed by the same key. The APK's version comes from `tauri.conf.json`.
