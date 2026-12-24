# Hearth

Watch videos together with friends and family in different places, as if you were on the same couch.

Hearth is a desktop app for friends and family in different places to watch a video that sits on **one person's own computer** (a movie, a show, a home video, a short clip, anything), together and in sync, while talking over voice. There is no streaming service and no central server holding the video. The person who has it **hosts a session on their own machine**, up to four others join with an **invite** the host copies and sends them (rooms hold **5 people**, the host included), and the video is streamed to them peer-to-peer while it is being downloaded, the way a YouTube video plays while it loads.

## Download

**[Download Hearth for Windows](https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.2.0_x64-setup.exe)** (version 0.2.0, about 6.5 MB, Windows 10 and 11, 64-bit). Release notes are on the [releases page](https://github.com/itsAbhinavS/Hearth/releases/latest).

The installer isn't code-signed yet, so Windows may say "Windows protected your PC". Click **More info**, then **Run anyway**. Everyone in a room needs the same version, and Hearth keeps itself up to date after that.

### Web version (preview)

**[Open Hearth in your browser](https://itsabhinavs.github.io/Hearth/)**. It has the same look, the intro, your name and avatar (kept in the browser) and the library, and works on phones, tablets and computers. Hosting, joining and adding videos are switched off on the web for now; use the Windows app for those.

## Screenshots

![Home screen with the library and a remembered friend online](docs/screenshots/home.jpg)

| | |
|---|---|
| ![Intro screen on first launch](docs/screenshots/welcome.jpg) | ![Name and avatar picker on first launch](docs/screenshots/name.jpg) |
| **First launch.** A one-line welcome. No account. | **Your name and avatar.** Type a name and pick an avatar on the same page, or keep your first letter. |
| ![Profile pop-up over a frosted backdrop](docs/screenshots/profile.jpg) | ![The host lets a friend in, with Remember ticked](docs/screenshots/join-request.jpg) |
| **Profile.** Click your own name or avatar to rename yourself or pick another avatar. Everyone in the room sees it at once. | **Join request.** The host decides who gets in. Remember makes them a trusted contact. |
| ![Room as the host, with three people in it](docs/screenshots/room.jpg) | ![A friend's Home screen when the host opens their room](docs/screenshots/friend-home.jpg) |
| **Room.** Up to 5 people, everyone's avatar at the top, the invite and the shared library. | **Remembered friends.** No invite next time: Hearth says the room is open, one click to join. |
| ![Shared loading screen while a guest is still downloading](docs/screenshots/loading.jpg) | ![The player with everyone's avatars and the mic](docs/screenshots/player.jpg) |
| **Shared loading screen.** Everyone waits while a guest's download catches up. | **Player.** Play, pause and seek stay in sync; avatars, mic and controls fade while watching. |

The videos in these screenshots are abstract test clips made with ffmpeg. Abhinav, Meera and Riya are demo names.

---

## The idea in plain words

1. Everyone installs Hearth. On first launch it asks **"What should we call you?"** and only a name and an avatar are stored (no account, no login). The avatar is a cartoon bear, cat, dog, kid or sprout, or just the first letter of the name.
2. The host drags a video (a movie, a home video, a clip) into Hearth.
   - Nothing is added straight away. An **Add this video?** pop-up shows a frame from the video, the file, its size and length, and a **Display Name** box (filled in from the file name, editable; it is the name everyone sees). **Upload** adds it, **Cancel** doesn't. Several files at once are asked about one by one.
   - Hearth makes **its own copy** in the app's library folder. The original file is never touched or moved.
   - Hearth gives that copy a **video ID**: the BLAKE3 hash of the file. The title is just a label; the ID is what identifies the video.
3. The host clicks **Host**. Hearth makes an **invite**, a line of text like `hearth-aeb3…`. The host clicks **Copy invite** and sends it to whoever they're watching with (WhatsApp, email, anything). A new room always gets a new invite, so an old one stops working.
4. A guest clicks **Join**, pastes the invite, and the host gets **"<name> wants to join. Accept?"**. If several people ask at once, the prompts queue up and the host answers them one by one ("1 more person is waiting to join after Meera"). Everyone in the room shows at the top right with their avatar, an online dot, a mic-off badge and a green glow while they talk, plus a count like **3/5**. A full room tells a sixth person so straight away, without asking the host.
   - **Remember** (ticked by default on the accept prompt) remembers each other. Next time there's no invite and no prompt: each Home screen shows the other with a live status (**Online**, **Hosting now**, **Offline**), and when the host opens a room the other person gets **"<name> opened their room. Join now?"** and joins with one click. Either side can **Forget** the other.
5. The guest sees the host's library. For every video Hearth compares the **video ID** with the guest's own library:
   - **Ready**: the guest already has this exact file (same ID), so nothing is downloaded again, even across many sessions.
   - **Partial 40%**: part of it was downloaded before; Hearth resumes from where it stopped.
   - **Not downloaded**: it will be streamed and saved as it plays.
6. Anyone in the room, host or guest, can start any video. **Each video is its own small room inside the room**:
   - Everyone who isn't watching anything gets **"<name> started <video>. Watch together?"**. The video waits for them until they open it or say **Not now**.
   - A video that's on shows **Watching** with the faces of the people in it on its library card. Click it to walk in at the same spot.
   - Several videos can be on at once, each with its own people (Abhinav and Meera on one, Riya on another). Starting another video moves you to it, and a video ends when the last person leaves it.
   - Voice stays room-wide: everyone hears everyone, whatever they're watching. In the player, people in another video show dimmed, with what they're watching.
7. While watching, the video keeps downloading in the background, **playhead first**. Every piece that arrives is saved, so by the end the guest has the full copy.
8. Anyone in a video can play, pause and seek it, whether or not the host is watching. Everyone in that video follows.
9. If a guest's download falls behind the playback, **everyone in that video pauses** and sees a loading screen (other videos carry on):
   - Everyone else sees: *"<guest> is still loading… 63%. Please wait."*
   - That guest sees: *"Loading from <host>'s device… 63%."*
   Everyone resumes together once there is enough buffered. Anyone else in the video can press **Start without <name>** if someone's connection dropped or they haven't opened it yet.
10. Anyone can **delete** a video from their own computer with the bin on its card (it asks first). It only goes from that computer:
    - A guest who deletes their copy sees it as **Not downloaded** again and can download it again while the host still has it.
    - When the host deletes it, it leaves the room's library; guests who downloaded it keep their own copy. Once nobody has it, it's gone.
    - The host can't delete a video someone is watching from them; the bin says who's watching.
    - Videos clean themselves up: one that hasn't been opened on a computer for **28 days** is removed from it automatically, and Hearth says so ("Removed Ember from this computer: not opened for 28 days."). Playing it, or a friend in your room watching it from your copy, counts as opening it. The check runs shortly after Hearth starts and then every hour, and never touches a video that's downloading.
11. When the host ends the session, every guest goes back to the home screen. Their downloaded (or partly downloaded) video stays on their machine for next time.
12. Voice chat runs inside the app over the same connection (headphones are needed, otherwise the video sound from the speakers goes back into the mic).

Everyone is on a **different network** (different cities, different ISPs, mobile data or broadband). Hearth connects them directly.

---

## How it is built

| Part | Choice | Why |
|---|---|---|
| App framework | **Tauri 2** (Rust core) + **React + TypeScript** (Vite) UI | Small installer, low RAM, Rust does networking and file work at native speed |
| Peer-to-peer link | **iroh** (QUIC) | Dials a peer by public key, does NAT hole punching, uses IPv6 when available (Jio/Airtel give IPv6, which sidesteps carrier NAT), end-to-end encrypted, falls back to a relay only when a direct path is impossible |
| Invite | `hearth-` + base32 of the host's iroh endpoint ID (its public key) and a random 128-bit room secret | The guest dials the host's key directly, and QUIC's handshake proves it reached the real host, so nobody can stand in for them. The secret can't be guessed, and a new one is made for every room. No lookup service in between |
| Who can join | Host approves every join request | Only someone with the current invite can even ask. Prompts queue up, one on screen at a time; a remembered person needs no invite |
| Room size | Up to **5 people**, the host included (`MAX_PEOPLE` in `net.rs`) | Every guest downloads from the host, so the host's upload is the limit: 4 guests streaming a ~5 Mbps video need ~20 Mbps up, which home fibre handles. Voice and sync are tiny (under 1 Mbps for five people). Guests connect to the host only (a star); the host forwards voice and mic on/off between them |
| Dropped connections | Ping every 2 s, lost after 8 s of silence | The guest reconnects by itself for up to a minute; the host keeps their seat for 90 s and lets that same device back in with no prompt. Everyone else stays connected. Playback holds for everyone until they're back (or the host starts without them), and downloads carry on from where they stopped |
| Video ID | **BLAKE3** of the whole file | Same file = same ID on both machines, so "already downloaded" is a simple lookup |
| Integrity | BLAKE3 of every 1 MiB chunk, listed in the video manifest | Each chunk is verified as it arrives; corrupt or tampered data is thrown away and re-requested |
| Transfer | Hearth's own chunk protocol on QUIC streams | Lets the downloader fetch exactly the chunks the player needs next, then fill the rest in the background. Downloads resume across sessions |
| Import | **ffmpeg** | Normalises every video into a streaming-friendly MP4 (H.264 + AAC, moov at the front). Remux only when the codecs are already right (seconds), re-encode otherwise |
| Player | HTML5 `<video>` inside the app, custom controls | Full control over play, pause, seek, buffering and the sync overlay |
| Icons | [Phosphor Icons](https://github.com/phosphor-icons/homepage) (`@phosphor-icons/react`), **fill** weight only | MIT, free for commercial use, one consistent set. Rules in CLAUDE.md |
| Play while downloading | Local HTTP range server in the Rust core (`127.0.0.1`) | The player asks for byte ranges; the core serves them from disk or fetches those chunks from the host first |
| Sync | Host is the clock, one state per video | The host's app keeps every video that's on, with its play state and its people. Who is in which video comes from each person's status (twice a second), so a lost message never leaves anyone stuck. Every play/pause/seek goes through the host. Small drift is corrected by nudging playback speed, big drift by seeking |
| Voice | Mic captured in the WebView with Chromium echo cancellation, noise suppression and auto gain, Opus 32 kbps / 20 ms frames (WebCodecs), sent as **QUIC datagrams** on the same connection | Same voice processing as a Meet call (and it cancels the video sound the app plays), no extra native libraries, and datagrams are never queued behind video data or retransmitted late |
| Distribution | Installer `.exe` on GitHub Releases + Hearth's own signed updater (`update.rs`) | Friends and family download once, updates arrive automatically |

### Shared buffering rules

- Each side reports "seconds buffered ahead of the playhead" twice a second.
- If anyone in a video drops below **3 s**, the host pauses that video for everyone in it and shows the loading screen with the slow person's name and download %. Other videos keep playing.
- Playback resumes for everyone when everyone has at least **15 s** buffered. The gap stops it from flickering.
- Drift under 0.5 s is fixed by playing at 0.95x / 1.05x for a moment. Bigger drift snaps to the host's position.

### Network notes

- Most home connections connect directly. When both sides are behind strict mobile NAT, iroh routes traffic through a relay (n0's public relays by default). It works but is slower; a self-hosted `iroh-relay` can be added later if needed.
- Videos are kept around 5 Mbps so a normal home upload (10 Mbps+) can stream 1080p smoothly. Host upload speed is the real limit.

---

## UI

Netflix-inspired dark cinema look, but with Hearth's own identity (no Netflix logo or font).

- Background `#141414`, accent red `#E50914`, white text, **Inter** font.
- **Hearth** wordmark in red (capital H, the rest lower case) beside the heart shield. The app icon is the same shield on a dark rounded tile.
- No Windows title bar: Hearth draws its own minimise, maximise and close buttons in the Windows style (flat, thin glyphs, red close on hover).
- Screens:
  1. **Welcome**: a one-line intro, then "What should we call you?" with the avatar panel on the same page.
  - **Profile**: click your own name or avatar (on Home, in the room or in the player) for a small pop-up over a frosted backdrop: rename yourself or pick another avatar. Everyone in the room sees it at once.
  - **Avatars**: one scrolling panel under the name. Shuffle comes first, then the first letter of your name (the default), then bears, cats, dogs, kids and sprouts all mixed together. They come from [DiceBear](https://www.dicebear.com)'s "For kids" styles (Bears, Cats, Dogs, Jonna Kids, Sprouts, all CC0 1.0 by DiceBear) and are drawn on each computer from a short `style:seed`, so nothing is downloaded and only that text is sent to the others.
  2. **Home**: big **Host** and **Join** buttons, remembered friends and family with their live status, and the library in a frosted panel over a fixed red glow.
  3. **Room**: top bar with everyone's avatars, mic state and a **3/5** count, the invite with one **Copy invite** button, library as poster rows with Ready / Partial / Not downloaded tags, drag-and-drop to import.
  4. **Player**: full screen, custom red controls, everyone's avatars and mic state, the shared loading overlay.

---

## Project layout

```
Hearth/
  src/              React + TypeScript UI
  src-tauri/        Rust core (Tauri app)
    src/library.rs  import, video IDs, manifests, partial downloads
    src/net.rs      iroh endpoint, host/join, reconnects, chunk protocol
    src/invite.rs   room invites (host's endpoint ID + room secret)
    src/stream.rs   local HTTP range server used by the player
    src/update.rs   automatic updates from GitHub Releases
    src/profile.rs  the user's name and avatar
  scripts/release.mjs  signs a release for the updater
```

App data (library, manifests, name) lives in `%APPDATA%/Hearth`. Set `HEARTH_DATA_DIR` to use another folder (handy for running two copies on one PC while testing).

## Installing

1. [Download the installer](https://github.com/itsAbhinavS/Hearth/releases/latest/download/Hearth_0.2.0_x64-setup.exe) (`Hearth_<version>_x64-setup.exe` from the [latest release](https://github.com/itsAbhinavS/Hearth/releases/latest)) and run it. It installs for the current user only, so no admin rights are needed.
2. Windows shows **"Windows protected your PC"** because the installer isn't code-signed yet. Click **More info → Run anyway** (once).
3. First launch: Hearth asks for your name and lets you pick an avatar.
4. **Host only:** the first time you add a video, Hearth offers **Install ffmpeg** (free, one click, uses winget). Guests never need it.
5. The first time you host, Windows Firewall may ask to allow Hearth on the network. Allow it, otherwise others can't connect to you directly.
6. The first time you turn the mic on, Hearth asks for microphone permission.

ffmpeg isn't bundled: the full build is ~230 MB per program, and only the host needs it, so bundling it would make everyone else's download ~20x bigger for nothing.

### Building the installer

```
npm install
npm run tauri build
```

Output: `src-tauri/target/release/bundle/nsis/Hearth_<version>_x64-setup.exe`

### Updates (automatic)

Updates are automatic and nobody has to accept anything. Hearth opens straight away without waiting for a check; a minute later, and every 30 minutes after that, it looks for a new version in the background (every 30 s while offline). A new version downloads by itself, with a small card in the bottom-left corner showing the progress bar, size, speed and time left (hidden while a video plays). A dropped connection pauses the download and it carries on by itself from where it stopped; a damaged download is thrown away and tried again at the next check. Once it's downloaded and checked, it installs right away, with a small progress window, and Hearth opens again by itself. Someone in a room is never cut off: the card says **"Hearth 0.3.0 is ready. It installs as soon as you leave the room."** and the install starts the moment they leave.

Where it looks: `https://github.com/itsAbhinavS/Hearth/releases/latest/download/latest.json`. That file names the version, installer URL, size and SHA-256, signed with an ed25519 key. The public half is compiled into the app (`PUBLIC_KEY` in `update.rs`), so a release that isn't signed with the private key, or a file that doesn't match the hash, is never run, and an older version is never offered.

To publish a release:

1. Bump the version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json` (the updater compares versions, so it has to go up).
2. `npm run tauri build`
3. `node scripts/release.mjs sign "What changed, in a line or two"` writes `release/latest.json` and a copy of the installer.
4. On GitHub, **Releases → Draft a new release**, tag `v<version>` on `main`, attach both files from `release/`, publish. Every copy picks it up within about 30 minutes (or a minute after it next opens) and installs it by itself.

The private key is in `~/.hearth/update-signing-key.pem` (made once with `node scripts/release.mjs keygen`). Keep a backup: without it no installed copy will take another update. It's never committed (`*.pem` and `release/` are ignored).

## Development

Requirements: Node 20+, Rust (stable, MSVC), Visual Studio C++ build tools, WebView2 (ships with Windows 11), ffmpeg on `PATH` (`winget install Gyan.FFmpeg`).

```
npm install
npm run tauri dev
```

Build the web version (to `dist-web/`, served from `/Hearth/`), and try it at http://localhost:4173/Hearth/:

```
npm run build:web
npm run preview:web
```

Pushing to `main` publishes it on GitHub Pages (`.github/workflows/web.yml`).

Build the installer:

```
npm run tauri build
```

### Testing on one PC

Run two copies with separate data folders (one hosts, one joins):

```
npx tauri build --debug --no-bundle
HEARTH_DATA_DIR=./.hearth-data-a  src-tauri/target/debug/hearth.exe
HEARTH_DATA_DIR=./.hearth-data-b  src-tauri/target/debug/hearth.exe
```

On one PC the download is instant, so the "still loading" screen never shows. Start the host copy with `HEARTH_THROTTLE_KBPS=450` to limit its upload and see the shared loading / resume behaviour.

Automated tests (need ffmpeg and a sample video):

```
cd src-tauri
HEARTH_TEST_VIDEOS="C:/videos/sample.mkv" cargo test -- --nocapture
```

- `tests/import.rs`: import, video ID, same file gives the same ID, library survives a restart, the name given in the upload pop-up, deleting a video (even while its file is open) and adding it again, and removing videos not opened for 28 days (older libraries start counting from the update).
- `tests/scenarios.rs`: joining, refusing and reconnecting between several app cores at once (see Status).
- `tests/resume_download.rs`: a download cut off twice still finishes and matches the host's hash; a guest who deletes their copy (also mid-download) can download it again, and once the host deletes it too it's gone.
- `tests/update.rs`: the updater against a local server: no release yet, same or older versions, forged or altered manifests, offline then back online, pause and resume with HTTP ranges, cancel, a dropped connection that resumes by itself, a damaged download that is thrown away and never run, a server that ignores ranges, a half-finished download from last time, and the automatic mode: no check before the first interval, installing with nobody pressing anything, waiting while someone is in a room, and retrying a damaged download.
- `tests/session.rs`: real end-to-end run over the internet: joining with an invite, iroh connection, join approval, library exchange, voice datagrams both ways, remembered-guest presence and rejoin without an invite (and no answer for strangers), seeking into an undownloaded part, full download, byte-identical copy, "host ended the session".

## Branches

- `main`: stable versions only.
- `develop`: integration branch; features land here once they work.
- `feature/*`: one branch per feature, merged into `develop` when done. `develop` goes to `main` when it reaches a stable version.

## Status (prototype)

Working:

- Custom window frame: no Windows title bar, Hearth's own top bar is the drag area with Windows-style minimize / maximize / close (they fade out with the player controls during a video), a slim floating scrollbar inset from the window edge (drag it or click the track), top bar turns solid on scroll
- One-line intro and name screen with an avatar picker on first launch, profile pop-up to rename yourself or change avatar at any time (shown to everyone in the room straight away), Netflix-style home, library with posters and Ready / Partial / Not downloaded tags
- Import by drag and drop or file picker, with an **Add this video?** pop-up (poster, size, length, editable name) before anything is added; delete from your own computer with a confirm step. Long names stay on one line and end in "…" everywhere (cards, player, toasts, pop-ups)
- ffmpeg conversion (remux when possible, GPU encode otherwise), BLAKE3 video ID
- Host with an invite (endpoint ID + room secret), join, host approval, online / offline status, "host ended the session"
- Failure handling, tested with real connections over the internet (`tests/scenarios.rs`): forged and old invites, a full room (5 people) and a sixth person, four people asking at the same moment, two people waiting for the last place, one guest dropping while the others carry on, a guest who never comes back, messages and voice reaching exactly the right people, renames and avatars reaching everyone mid-session and after a reconnect, cancelling while the host decides, double clicks on Host and Join, broken and silent connections that reconnect by themselves, the host closing the room or vanishing, and downloads cut off twice that still finish byte-identical (`tests/resume_download.rs`)
- Sync tested under bad networks (`src/sync.test.ts`, `npm test`): skewed clocks, delay and jitter, lost messages, dropouts, everyone clicking at the same instant in rooms of up to 5, a guest dropping or leaving while the room waits, plus 40 random rooms (`FUZZ_SEEDS=300 npm test` for more)
- Same video ID on the guest's side = no download again, partial downloads resume
- Play while downloading (playhead first, background fill, every chunk verified)
- "<name> started <video>. Watch together?" prompt
- Synced play / pause / seek from anyone in the room, drift correction, shared loading screen with name and %, "Start without <name>" for anyone in the video; every video its own little room (several at once, walk in at the same spot)
- Remembered friends and family: every install keeps one permanent device key, so its iroh ID never changes. A remembered person joins straight from the Home screen with no invite or prompt. Live presence (online / hosting) over a separate small protocol that only answers trusted devices, checked every 15 s and pushed instantly when someone opens a room
- Voice chat: mic button in the room and the player (off until pressed, Windows / WebView asks for mic permission the first time), live level ring, speaking glow and a volume slider per person (click their avatar), the host forwards each voice to the others, ~60 ms jitter buffer that drops old audio so the delay never grows

- First release, [v0.2.0](https://github.com/itsAbhinavS/Hearth/releases/tag/v0.2.0), published with a signed `latest.json`
- Automatic updates: never holds up opening Hearth, checks GitHub Releases a minute after launch and every 30 minutes (every 30 s while offline), downloads and installs by itself with a progress card in the corner, waits until you leave a room, signed and hash-checked before the installer runs

Not done yet:

1. Posters for videos the guest hasn't downloaded yet
2. Subtitles
3. Code-sign the installer, so Windows stops showing "Windows protected your PC"
