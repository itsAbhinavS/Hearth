<p align="center">
  <img src="src-tauri/icons/128x128.png" width="96" alt="Hearth's heart shield">
</p>

<h1 align="center">Hearth</h1>

<p align="center">
  <b>Watch videos together with friends and family in different places, in sync, with voice chat.</b>
</p>

<p align="center">
  <a href="https://github.com/itsAbhinavS/Hearth/releases/latest"><img src="https://img.shields.io/github/v/release/itsAbhinavS/Hearth?label=latest%20version&style=flat-square&color=e50914" alt="Latest version"></a>
  <a href="https://itsabhinavs.github.io/Hearth/"><img src="https://img.shields.io/badge/Hearth%20web-open%20in%20your%20browser-e50914?style=flat-square" alt="Open Hearth web"></a>
</p>

## Download

One person runs **Hearth Server** on their computer. Everyone else just opens **Hearth web** in a browser.

<p align="center">
  <a href="https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_x64-setup.exe"><img src="https://img.shields.io/badge/Download%20for-Windows-0078D4?style=for-the-badge&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTEgMWgxMC41djEwLjVIMXpNMTIuNSAxSDIzdjEwLjVIMTIuNXpNMSAxMi41aDEwLjVWMjNIMXpNMTIuNSAxMi41SDIzVjIzSDEyLjV6Ii8+PC9zdmc+" alt="Download for Windows"></a>
  <a href="https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_universal.dmg"><img src="https://img.shields.io/badge/Download%20for-macOS-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download for macOS"></a>
  <a href="https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_amd64.AppImage"><img src="https://img.shields.io/badge/Download%20for-Linux-E95420?style=for-the-badge&logo=linux&logoColor=white" alt="Download for Linux"></a>
</p>

<p align="center">
  <a href="https://itsabhinavs.github.io/Hearth/"><img src="https://img.shields.io/badge/Open-Hearth%20web-E50914?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Open Hearth web"></a>
</p>

| | File | Works on |
|---|---|---|
| **Windows** | [Hearth_0.4.0_x64-setup.exe](https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_x64-setup.exe) | Windows 10 and 11, 64-bit |
| **macOS** | [Hearth_0.4.0_universal.dmg](https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_universal.dmg) | macOS 11 or later, Apple silicon and Intel |
| **Linux** | [Hearth_0.4.0_amd64.AppImage](https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_amd64.AppImage) | 64-bit Ubuntu 22.04 or later, Debian, Fedora and others |
| **Hearth web** | [itsabhinavs.github.io/Hearth](https://itsabhinavs.github.io/Hearth/) | Any modern browser on a computer, tablet or phone |

Version 0.4.0. Every version and its notes: [releases page](https://github.com/itsAbhinavS/Hearth/releases). Hearth isn't code-signed yet, so the first time it opens your system may warn you; [Installing Hearth Server](#installing-hearth-server) has the one-time steps for each system. After that it keeps itself up to date.

## What Hearth does

- **Watch together from anywhere.** Up to 6 people watch the same video at the same moment. Play, pause or skip, and it happens for everyone.
- **Talk while you watch.** Built-in voice chat, like a call.
- **Your videos stay yours.** Videos are never uploaded. Whoever adds a video keeps it on their own computer; the others stream it while they watch.
- **No accounts.** Pick a name and an avatar, and join with a token.
- **Free and simple.** No subscription, no sign-up, nothing to set up beyond one app for one person.

## How to watch together

1. **One person starts the server.** Install Hearth Server, open it and press **Start server**. Press **Copy token** and send the token to friends and family (WhatsApp, email, anything). Keep the window open while you watch.
2. **Everyone joins.** Open [Hearth web](https://itsabhinavs.github.io/Hearth/), pick a name, press **Join** and paste the token.
3. **Add a video and watch.** Drop a video (MP4 or WebM) on the page. Everyone sees it in the shared library; click it to watch, and the others get a "Watch together?" notice.

## In short, how it works

- **Hearth Server** is a small desktop app (Tauri 2, Rust and TypeScript). It connects everyone and passes video and voice between them. Nothing is stored on it.
- **Hearth web** is a React web app on GitHub Pages. It plays videos in the browser and keeps them in sync.
- Browsers connect straight to the server with **WebRTC** (encrypted). The token is used to find the server through public relays, with every message sealed by the token's key (**AES-256-GCM**).
- Videos stream in 64 KiB pieces from the owner's browser, through the server, to everyone watching; a service worker lets the browser play them like any web video.
- Voice is Opus, with echo cancellation and noise suppression.
- Updates are signed (**ed25519**) and install by themselves, never while someone is watching.

The rest of this page goes into detail: design, building, testing and releases.

## Screenshots

| | |
|---|---|
| ![The shared library in Hearth web, with the eye showing who is watching and one notice](docs/screenshots/room.jpg) | ![The player with everyone's avatars and the mic](docs/screenshots/player.jpg) |
| **The shared library.** Everyone's videos with thumbnail, length, size and whose it is. The eye shows who is watching, and one notice asks if you'd like to join them. | **Player.** Play, pause and seek stay in sync for everyone in the video; avatars, mic and controls fade while watching. |
| ![Hearth Server on, with 3 of 6 people connected](docs/screenshots/server.jpg) | ![Hearth web's home screen with My videos](docs/screenshots/home.jpg) |
| **Hearth Server.** Start it, copy the token, keep it open. It shows that it's on, who's connected and how fast it's sending and receiving. | **Home.** Join with the token, and your own videos, which stay on your computer. |
| ![Intro screen on a first visit](docs/screenshots/welcome.jpg) | ![Name and avatar picker on a first visit](docs/screenshots/name.jpg) |
| **First visit.** A one-line welcome. No account. | **Your name and avatar.** Type a name and pick an avatar, or keep your first letter. |
| ![Profile pop-up over a frosted backdrop](docs/screenshots/profile.jpg) | |
| **Profile.** Click your own avatar to rename yourself or pick another one. Everyone connected sees it at once. | |

Screenshots from version 0.3.1. The videos are abstract test clips made with ffmpeg; Meera, Riya, Kabir and Anu are demo names.

---

## The idea in plain words

1. **The server.** Hearth Server opens on a simple screen: what it is and a **Start server** button. Once it's on, it shows only that it's on, how many people are connected (out of 6), how fast it's sending and receiving, the token with **Copy token**, and a link to Hearth web. The token stays the same each time the server starts; **Use a new token** makes a new one (the old one stops working). While the server is on the computer doesn't go to sleep (the screen still can).
2. **Joining.** In Hearth web, everyone picks a name and an avatar (kept in their browser; no account). **Join** takes the token, even pasted inside a longer message. Reloading the page rejoins by itself and keeps your place.
3. **Adding a video.** Drop it on the page or click **+**. An **Add this video?** pop-up shows a frame from it, its size and length, and a **Display Name** (from the file name, editable). Nothing is uploaded: the browser reads the length and a thumbnail and remembers the video. Videos the browser can't play (it checks) are refused here, before anyone else sees them. MP4 (H.264) and WebM play everywhere.
4. **The shared library.** Everyone's videos appear as cards with the thumbnail, length, size and whose it is. A video is in the library while its owner is connected; if their connection drops, it says "Meera is away" until they're back.
5. **Watching.** Click any card. **Each video is its own small room**: anyone can start one, walk into one that's on (at the same spot), and play, pause or seek it for everyone in it. Several videos can be on at once.
   - Everyone watching nothing gets **one** notice saying who is watching it: **"Meera and Riya are watching Ember. Watch together?"**. It updates as people come and go.
   - A card that someone is watching shows an **eye**. Hover it (or tap it) to see how many are watching and who.
6. **Loading.** If anyone in a video runs short of video, everyone in that video pauses on a loading screen (*"Loading from Meera's computer… 63%"*, and for the others *"Riya is still loading…"*), then everyone resumes together. **Start without <name>** carries on without someone whose connection dropped.
7. **Voice.** A mic button in the room and the player; everyone hears everyone, whatever they're watching. Headphones give the clearest sound.
8. **Leaving.** **Leave** frees your seat at once, and your videos leave the library. A dropped connection keeps the seat for a minute and reconnects by itself. When the server stops, everyone goes back to the Home screen with "The server was stopped."
9. **Your own videos** stay listed in your browser. Remove one with the bin on its card (the file on your computer isn't touched). After a reload, Chrome and Edge open the file again with one click (**Click to allow**); other browsers ask you to pick the file once more (**Find the file**), or you can just drop it again.

---

## How it is built

| Part | Choice | Why |
|---|---|---|
| Hearth Server | **Tauri 2** window running the server in TypeScript (`src/server/engine.ts`); a small Rust core for updates, keeping the computer awake and opening the browser (`src-tauri/src/system.rs` has what differs per system) | WebView2 (Windows) and WKWebView (macOS) have WebRTC built in, so the server speaks to browsers natively and the download stays small. Linux's WebKitGTK has no WebRTC, so there the same server page gets it from Rust: `src/server/native-rtc.ts` stands in for `RTCPeerConnection` and drives connections made with [webrtc-rs](https://github.com/webrtc-rs/webrtc) (`src-tauri/src/rtc.rs`) |
| Hearth web | **React + TypeScript** (Vite) on **GitHub Pages** | Nothing to install for friends and family; works on any computer, tablet or phone with a modern browser |
| Finding the server | The token gives a relay topic and an **AES-256-GCM** key (`src/shared/token.ts`). A browser sends a WebRTC offer through free public **MQTT relays** (HiveMQ, EMQX, Mosquitto, all at once); the server answers the same way (`src/shared/signal.ts`) | No server of our own to run. Everything on the relays is sealed with the token's key, so they can't read or fake it, and the topic says nothing about the token |
| Connection | One **WebRTC** connection per browser, straight to the server, with STUN from Google and Cloudflare | Direct and encrypted. Three channels: control messages (JSON), video pieces (binary, reliable) and voice (unreliable, never queued behind video) |
| Streaming | 64 KiB pieces. A viewer asks the server; the server answers from memory (up to 384 MB) or asks the owner's browser, which reads that part of the file and sends it back | The owner uploads each piece once however many people watch. Nothing is downloaded for keeps |
| Player | HTML5 `<video>` fed by a **service worker** (`public/sw.js`) that answers its range requests from the connection (`src/client/stream.ts`) | The browser plays and seeks it like any web video. Your own videos play straight from the file |
| Your videos | Kept in the browser's IndexedDB (name, size, length, thumbnail), with a file handle where the browser allows (`src/client/local.ts`) | Nothing uploaded; Chrome and Edge can reopen the file after a reload |
| Sync | The server is the clock, one state per video (`src/sync.ts`) | Who is in which video comes from each person's status, twice a second, so a lost message never leaves anyone stuck. Small drift is fixed by playing at 0.95x / 1.05x, big drift by seeking |
| Voice | Mic captured with echo cancellation, noise suppression and auto gain, Opus 32 kbps / 20 ms frames (WebCodecs), relayed by the server (`src/voice.ts`) | The same voice processing as a Meet call |
| Avatars | [DiceBear](https://www.dicebear.com) "For kids" styles (Bears, Cats, Dogs, Jonna Kids, Sprouts, all CC0), drawn in the browser from a short `style:seed` | Nothing downloaded; only that text is sent |
| Icons | [Phosphor Icons](https://github.com/phosphor-icons/homepage) (`@phosphor-icons/react`), **fill** weight only | MIT, one consistent set. Rules in CLAUDE.md |
| Updates | Hearth Server's own signed updater (`src-tauri/src/update.rs`) from GitHub Releases, on all three systems; Hearth web updates when the page loads | Nobody has to do anything |
| Builds | GitHub Actions builds all three and tests each build with two people in Chrome (`.github/workflows/desktop.yml`, `scripts/e2e.mjs`) | Mac and Linux are built and checked on real Mac and Linux machines |

### Shared buffering rules

- Each person reports "seconds ready ahead of the playhead" twice a second: what the player has buffered plus what the tab holds in memory. While watching, the next 30 s are fetched ahead.
- If anyone in a video drops below **3 s**, that video pauses for everyone in it with the loading screen. Other videos keep playing.
- It resumes for everyone once everyone has at least **15 s** ready. The gap stops it from flickering.

### Network notes

- The owner's upload speed is the limit for a video nobody has watched yet; after that the server's memory serves it. On one PC, a test video streamed at about 4.5 MB/s from the owner and 7.4 MB/s from the server's memory.
- WebRTC connects directly in most homes and on mobile data. Two very strict networks (some offices, some carrier NATs) may not connect without a TURN relay, which Hearth doesn't run yet; trying another network usually works.
- Browsers: Chrome, Edge and Firefox on computers and Android. Safari may not have the voice codec (WebCodecs Opus). A private window can block the service worker, which streaming needs.

---

## UI

Netflix-inspired dark look with Hearth's own identity: background `#141414`, red `#E50914`, **Inter**, the red **Hearth** wordmark beside the heart shield.

- **Hearth Server**: one small window. On Windows and Linux it has no system title bar (Hearth's own minimise, maximise and close buttons); on a Mac it keeps the usual red, yellow and green buttons. Start screen, then the status: a green dot, People / Sending / Receiving, the token and **Copy token**, the Hearth web link and **Stop server**.
- **Hearth web**:
  1. **Welcome**: a one-line intro, then "What should we call you?" with the avatar picker.
  2. **Home**: **Join**, a link to get Hearth Server, and **My videos**.
  3. **Room** (connected): everyone's avatars, mic state and a **3/6** count, the mic button and **Leave**; the shared **Library** with the eye on videos someone is watching.
  4. **Player**: full screen, custom red controls, everyone's avatars and mic state, the shared loading overlay.

---

## Project layout

```
Hearth/
  src/
    main.tsx          one entry: Hearth web (App.tsx) or Hearth Server (server/ServerApp.tsx)
    App.tsx, screens/, components/   Hearth web's screens
    server/           Hearth Server: engine.ts (the server), ServerApp.tsx (its screen), native.ts (calls into Rust)
    client/           Hearth web's side: client.ts (connection, streaming), local.ts (your videos), stream.ts
    shared/           both sides: protocol.ts, token.ts, signal.ts, mqtt.ts, rtc.ts, cache.ts
    sync.ts           watch-together sync
    voice.ts          voice chat
  public/sw.js        the streaming service worker (Hearth web)
    server/native-rtc.ts  RTCPeerConnection for Linux, backed by src-tauri/src/rtc.rs
  src-tauri/          Hearth Server's Rust core: lib.rs, system.rs (per system), update.rs, rtc.rs (Linux WebRTC)
    tauri.conf.json   window and installer; tauri.macos.conf.json and tauri.linux.conf.json change them per system
  scripts/release.mjs signs a release for the updater
  scripts/e2e.mjs     tests a built Hearth Server with two people in Chrome
  .github/workflows/  web.yml publishes Hearth web; desktop.yml builds and tests Hearth Server on all three systems
```

## Installing Hearth Server

**Windows**

1. [Download the installer](https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_x64-setup.exe) and run it. It installs for the current user only, so no admin rights are needed.
2. Windows shows **"Windows protected your PC"** because the installer isn't code-signed yet. Click **More info → Run anyway** (once).
3. The first time you start the server, Windows Firewall may ask to allow Hearth on the network. Allow it, so browsers can connect to it directly.

**macOS**

1. [Download the disk image](https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_universal.dmg), open it and drag **Hearth** to **Applications**. One download works on Apple silicon and Intel Macs.
2. Open Hearth from Applications. The app isn't notarized by Apple yet, so the Mac says it can't check it: click **Done**, then open **System Settings → Privacy & Security**, scroll down and click **Open Anyway** next to Hearth (once). On macOS 14 and earlier, Control-click Hearth in Applications and choose **Open** instead.
3. When the Mac asks to let Hearth find devices on local networks, or (with the firewall on) to accept incoming connections, click **Allow**, so browsers can connect to it.

Keep Hearth in Applications (or any folder you can write to): it updates by replacing itself there.

**Linux**

1. [Download the AppImage](https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.4.0_amd64.AppImage) and make it executable: in your file manager, **Properties → Permissions → Allow executing file as program**, or `chmod +x Hearth_0.4.0_amd64.AppImage`.
2. Double-click it, or run `./Hearth_0.4.0_amd64.AppImage`.
3. AppImages need FUSE 2. If it doesn't start on Ubuntu 22.04 or later, install it: `sudo apt install libfuse2` (`libfuse2t64` on Ubuntu 24.04).

Keep the AppImage in a folder you own (your home folder, `~/Applications`): it updates by replacing that file.

### Building

```
npm install
npm run tauri build
```

| System | Needs | Output |
|---|---|---|
| Windows | Rust (MSVC), Visual Studio C++ build tools | `src-tauri/target/release/bundle/nsis/Hearth_<version>_x64-setup.exe` |
| macOS | Rust, Xcode command line tools; `rustup target add aarch64-apple-darwin x86_64-apple-darwin` and `npm run tauri build -- --target universal-apple-darwin` for one app for both kinds of Mac | `src-tauri/target/universal-apple-darwin/release/bundle/dmg/Hearth_<version>_universal.dmg` and `…/bundle/macos/Hearth.app` |
| Linux | Rust; `sudo apt install libwebkit2gtk-4.1-dev librsvg2-dev patchelf` (Debian, Ubuntu) | `src-tauri/target/release/bundle/appimage/Hearth_<version>_amd64.AppImage` |

GitHub Actions does all three on every push (`.github/workflows/desktop.yml`) and keeps the files as artifacts of each run.

### Updates (automatic)

Hearth Server updates itself on Windows, macOS and Linux, and nobody has to accept anything. A minute after it opens, and every 30 minutes after that, it looks for a new version in the background (every 30 s while offline), downloads it with a small progress card in the corner, and installs it, then opens again by itself. Nobody watching is ever cut off: the card says, for example, **"Hearth 0.4.0 is ready. It installs once nobody is connected."** If the server was on, the new version starts it again with the same token.

How each system installs it: Windows runs the new installer; macOS unpacks the new Hearth.app next to the old one and swaps them; Linux replaces the AppImage file. Then the new version opens.

Where it looks: `https://github.com/itsAbhinavS/Hearth/releases/latest/download/latest.json`. That file names the version and, for each system, the file's URL, size and SHA-256, each signed with an ed25519 key whose public half is compiled into the app (`PUBLIC_KEY` in `update.rs`). The Windows installer is at the top level, as every copy since 0.2.0 reads it; the Mac and Linux files are under `platforms`. An unsigned release, a file that doesn't match the hash, or an older version is never run.

To publish a release:

1. Bump the version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json`, and merge to `main`.
2. `npm run tauri build` on Windows.
3. From that commit's **Desktop** run on GitHub Actions, put the macOS and Linux files in `release/`: `Hearth_<version>_universal.dmg`, `Hearth_<version>_universal.app.tar.gz` and `Hearth_<version>_amd64.AppImage`.
4. `node scripts/release.mjs sign "What changed, in a line or two"` signs all of them into `release/latest.json` and lists the files to upload.
5. On GitHub, **Releases → Draft a new release**, tag `v<version>` on `main`, attach those files, publish. Every copy installs it by itself within about 30 minutes.

The private key is in `~/.hearth/update-signing-key.pem` (made once with `node scripts/release.mjs keygen`). Keep a backup: without it no installed copy will take another update. It's never committed.

## Development

Requirements: Node 20+, Rust (stable), and what [Building](#building) lists for your system.

```
npm install
npm run tauri dev        # Hearth Server in its window
npx vite --mode web      # Hearth web at http://localhost:1420/Hearth/
```

Build and try Hearth web the way GitHub Pages serves it (to `dist-web/`, at http://localhost:4173/Hearth/). Pushing to `main` publishes it (`.github/workflows/web.yml`).

```
npm run build:web
npm run preview:web
```

### Testing on one PC

The server screen also runs in a browser tab (`npm run build` then `npx vite preview --port 4174`), which makes it easy to try everything at once: start the server in one tab, then open Hearth web in tabs with different addresses (`http://localhost:4173/Hearth/`, `http://127.0.0.1:4173/Hearth/`, `http://kabir.localhost:4173/Hearth/`), so each is a different person with its own name and videos.

Automated tests:

```
npm test                                  # sync under bad networks, and the shared protocol pieces
cd src-tauri && cargo test --test update  # the automatic updater (~10 s)
node scripts/e2e.mjs --app <Hearth Server> --video <mp4>   # a built app with two people in Chrome
```

- `src/sync.test.ts`: skewed clocks, delay and jitter, lost messages, dropouts, everyone clicking at once, people dropping or leaving while a video waits, plus 40 random rooms (`FUZZ_SEEDS=300 npm test` for more).
- `src/shared/shared.test.ts`: tokens (round trip, pasted in a message, refusing anything else), sealing (other tokens and altered bytes refused), the MQTT codec (packets split and joined in any way), video pieces and voice frames, the byte cache, and the checks on what the other side sends.
- `scripts/e2e.mjs`: starts a built Hearth Server, has Meera and Riya join it in headless Chrome, add a video, watch it streamed through the server, and play, pause and skip in sync. Needs Hearth web served (`npm run build:web && npm run preview:web`). CI runs it on Windows, macOS and Linux. On Windows, `HEARTH_NATIVE_RTC=1` with a `--features native-rtc` build tries the Linux WebRTC path.
- `src-tauri/tests/update.rs`: the updater against a local server: no release yet, older versions, forged or altered manifests, offline then online, pause and resume, a dropped connection, a damaged download that is never run, and waiting while someone is connected.

## Releases

- **0.4.0**: Hearth Server for **macOS** and **Linux**, updating itself like the Windows one. Hearth web's download link names your own system.
- **0.3.1**: the maximize button showed only a corner of its square on screens set to 125% scaling; the window buttons now stay sharp at any scaling.
- **0.3.0**: Hearth becomes Hearth Server (Windows) and Hearth web (browser). An installed 0.2.0 updated to it by itself.
- **0.2.0**: the first peer-to-peer desktop app, where the host's PC streamed to up to four others.

Every release, with its installer and notes, is on the [releases page](https://github.com/itsAbhinavS/Hearth/releases).

## Branches

- `main`: stable versions only. Every release is tagged on it (`v0.4.0`, …).
- `develop`: integration branch; features land here once they work.
- `feature/*`: one branch per feature, merged into `develop` when done. They're all on GitHub, so each piece of work can be looked at on its own.

## Status (prototype)

Working:

- Hearth Server on Windows, macOS and Linux: start / stop, the token (Copy, new token), live status (people, sending and receiving speed), the computer kept awake while on, automatic updates that wait while anyone is connected and start the server again afterwards
- Hearth web: name and avatar, Join with the token (also inside a pasted message), rejoining by itself after a reload or a dropped connection, up to 6 people
- Adding videos from the browser without uploading them: thumbnail, length and size read in the browser, unplayable videos refused, remembered across reloads
- Streaming through the server with its memory cache, byte-identical to the original, range requests for seeking
- Sync per video, the single "who's watching" notice, the eye with who's watching, shared loading screen, "Start without", voice chat

Not done yet:

1. A TURN relay for the rare networks where a direct connection fails
2. Subtitles
3. Code-sign the Windows installer and notarize the Mac app, so neither system warns on first open

The first peer-to-peer version of Hearth (every person ran the desktop app; the host's PC streamed with iroh) is in the git history up to the 0.2.0 release.
