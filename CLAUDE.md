# Hearth

Desktop app for two people in different places to watch a movie from the host's own computer in sync, with voice chat. No server: the host's PC is the host. README.md has the full design; this file holds the rules for working on the code.

## Stack

- Tauri 2 desktop app: Rust core in `src-tauri/`, React 19 + TypeScript + Vite UI in `src/`
- P2P: iroh (QUIC) with the ALPN `hearth/1`. The 6-digit room code finds the host through a pkarr record on the Mainline DHT.
- Identity and trust: one permanent ed25519 key per install (`identity.key`, `src-tauri/src/partners.rs`). Remembered partners are in `partners.json`. A second ALPN, `hearth/presence/1`, reports online / hosting status, and only to trusted devices.
- Movies: converted with ffmpeg to H.264/AAC MP4 with faststart. A movie's ID is the BLAKE3 hash of the file. Files are split into 1 MiB chunks, each with its own hash.
- Downloads use Hearth's own chunk protocol (`src-tauri/src/net.rs`), fetching the chunks at the playhead first. Playback goes through a local axum range server (`src-tauri/src/stream.rs`).
- Sync: the host holds the playback state (`src/sync.ts`).
- Voice: the mic is captured in the WebView with echo cancellation, noise suppression and auto gain. It's encoded to Opus with WebCodecs and sent as QUIC datagrams (`src/voice.ts`).
- Font: Inter, bundled through `@fontsource-variable/inter`. The app loads nothing from a CDN.

## Icons: Phosphor only, Fill weight only

- Get every icon from **Phosphor Icons**: https://github.com/phosphor-icons/homepage (MIT, free for commercial use). The site is https://phosphoricons.com.
  - In code, use the npm package that site uses: `@phosphor-icons/react`.
- Always use the **fill** weight. Never use thin, light, regular, bold or duotone.
- Import icons only from `src/icons.ts`, never straight from the package. To use a new icon, add it to the export list in `src/icons.ts` first.
- `src/main.tsx` wraps the app in an `IconContext` with `weight: "fill"`, size `1.15em` and `currentColor`, so icons take on the text size and colour around them. Don't pass `weight` to individual icons.
- No emoji or Unicode symbols used as icons (▶, ❚❚, ⛶, 🎙️ and so on).
- To find an icon, search phosphoricons.com and use its PascalCase name, e.g. `Play`, `Microphone`, `CornersOut`.

## Look

Netflix-like dark theme: background `#141414`, red `#e50914`, all colours as CSS variables in `src/styles.css`. Plain CSS, no UI framework.

- **No native title bar.** The window has `decorations: false`. Minimize, maximize/restore and close are `src/components/WindowControls.tsx` (Phosphor fill `MinusCircle`, `ArrowCircleUpRight`/`ArrowCircleDownLeft`, `XCircle`), fixed in the top-right corner over every screen.
- Any screen with a top bar must keep `--controls-w` free on the right and mark the bar and its empty containers `data-tauri-drag-region`, so the window can be dragged. A screen with no bar uses `<div className="drag-strip" data-tauri-drag-region />`.
- Spacing: `--gutter` is the one left/right margin, shared by the bar, hero, rows and player. `--bar-h` is the top bar height.

## Commands (Git Bash)

```
export PATH="$HOME/.cargo/bin:$PATH"
npm run tauri dev                      # run in development
npx tsc --noEmit                       # type-check the UI
cd src-tauri && cargo test --test import   # needs ffmpeg; HEARTH_TEST_VIDEOS=<file>
cd src-tauri && cargo test --test session  # real P2P run over the internet
npm run tauri build                    # installer in src-tauri/target/release/bundle/nsis/
```

- `HEARTH_DATA_DIR`: data folder (default `%APPDATA%/Hearth`). Use two different folders to run two copies on one PC.
- `HEARTH_THROTTLE_KBPS`: slows the host's upload, to test the loading screen.

## Rules

- Keep files LF (`.gitattributes` sets this). `core.autocrlf` is on for this machine.
- ffmpeg isn't bundled. The app finds it next to the exe, on PATH, or in a winget install, and offers a one-click winget install. Only the host needs it.
- Git: use git-flow branches. `main` is for stable versions, `develop` is the working branch, and each piece of work goes on a `feature/*` branch that's fast-forward merged into develop. Write commit messages in the owner's plain style, with no AI co-author lines. Push at most 8 commits a day; any extra stay local.
