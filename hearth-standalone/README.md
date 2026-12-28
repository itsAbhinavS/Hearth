# Hearth Standalone

The original Hearth (versions up to 0.2.0), brought back as its own app. Everyone installs it, and the host's computer streams straight to the others, with no server in between. For the current Hearth, where one person runs Hearth Server and everyone joins in the browser, see [hearth-server-web](../hearth-server-web/README.md) and the [front page](../README.md).

Watch videos together with friends and family in different places, as if you were on the same couch.

Hearth Standalone is an app (Windows, and Android to join and watch) for friends and family in different places to watch videos that sit on **their own computers** (a movie, a show, a home video, a short clip, anything), together and in sync, while talking over voice. There is no streaming service and no central server holding the video. One person **hosts a room on their own machine**, up to four others join with an **invite** the host copies and sends them (rooms hold **5 people**, the host included), and everyone can add videos. A video is never copied, converted or downloaded: it plays **straight from the file of whoever added it**, streamed peer-to-peer piece by piece, the way a YouTube video plays while it loads. Hearth takes no disk space for videos.

## Download

| | File | Works on |
|---|---|---|
| **Windows** | [Hearth-Standalone_0.2.1_x64-setup.exe](https://github.com/itsAbhinavS/Hearth/releases/download/standalone-v0.2.1/Hearth-Standalone_0.2.1_x64-setup.exe) | Windows 10 and 11, 64-bit. Hosts rooms, adds videos, joins and watches. |
| **Android** | [Hearth-Standalone_0.2.1.apk](https://github.com/itsAbhinavS/Hearth/releases/download/standalone-v0.2.1/Hearth-Standalone_0.2.1.apk) | Android 7 or later. Joins a room and watches. |

Version 0.2.1 ([notes](https://github.com/itsAbhinavS/Hearth/releases/tag/standalone-v0.2.1)). It installs as **Hearth Standalone**, next to Hearth Server if you have that too. The Windows installer isn't code-signed yet, so Windows may say "Windows protected your PC": click **More info**, then **Run anyway**. Everyone in a room needs the same version; the Windows app keeps itself up to date after that. For the phone, see [On an Android phone](#on-an-android-phone).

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
| ![Shared loading screen while a guest's stream catches up](docs/screenshots/loading.jpg) | ![The player with everyone's avatars and the mic](docs/screenshots/player.jpg) |
| **Shared loading screen.** Everyone waits while a guest's stream catches up. | **Player.** Play, pause and seek stay in sync; avatars, mic and controls fade while watching. |

The videos in these screenshots are abstract test clips. Abhinav, Meera and Riya are demo names. The screenshots are from before videos streamed from their owner's file, so their tags (Ready, Partial) are the old ones.

---

## The idea in plain words

1. Everyone installs Hearth. On first launch it asks **"What should we call you?"** and only a name and an avatar are stored (no account, no login). The avatar is a cartoon bear, cat, dog, kid or sprout, or just the first letter of the name.
2. Anyone drags a video (a movie, a home video, a clip) into Hearth, at home or in a room.
   - Nothing is added straight away. An **Add this video?** pop-up plays the file once, hidden and muted, to check it plays, read its length and take a frame for the poster. It shows the frame, the file, its size and length, and a **Display Name** box (filled in from the file name, editable; it is the name everyone sees). **Add** adds it, **Cancel** doesn't. Several files at once are asked about one by one.
   - **Nothing is copied.** Hearth remembers where the file is (and a small poster frame), and plays it from there. Move or delete the file and its card says **File missing**; add it again from where it is now.
   - Hearth plays what its window can play: MP4 (H.264 + AAC) and WebM work everywhere. A file it can't play is refused in the pop-up, with that message, instead of being added and failing later.
3. The host clicks **Host**. Hearth makes an **invite**, a line of text like `hearth-aeb3…`. The host clicks **Copy invite** and sends it to whoever they're watching with (WhatsApp, email, anything). A new room always gets a new invite, so an old one stops working.
4. A guest clicks **Join**, pastes the invite, and the host gets **"<name> wants to join. Accept?"**. If several people ask at once, the prompts queue up and the host answers them one by one ("1 more person is waiting to join after Meera"). Everyone in the room shows at the top right with their avatar, an online dot, a mic-off badge and a green glow while they talk, plus a count like **3/5**. A full room tells a sixth person so straight away, without asking the host.
   - **Remember** (ticked by default on the accept prompt) remembers each other. Next time there's no invite and no prompt: each Home screen shows the other with a live status (**Online**, **Hosting now**, **Offline**), and when the host opens a room the other person gets **"<name> opened their room. Join now?"** and joins with one click. Either side can **Forget** the other.
5. Everyone in the room sees **everyone's videos** in one row, each with whose it is (**Yours**, or **Meera's**). Guests' videos join the room when they join (or add one) and leave with them.
6. Anyone in the room, host or guest, can start any video. **Each video is its own small room inside the room**:
   - Everyone who isn't watching anything gets **"<name> started <video>. Watch together?"**. The video waits for them until they open it or say **Not now**.
   - A video that's on shows **Watching** with the faces of the people in it on its library card. Click it to walk in at the same spot.
   - Several videos can be on at once, each with its own people (Abhinav and Meera on one, Riya on another). Starting another video moves you to it, and a video ends when the last person leaves it.
   - Voice stays room-wide: everyone hears everyone, whatever they're watching. In the player, people in another video show dimmed, with what they're watching.
7. While watching, the next minute or so of the video streams ahead of the playhead and is kept **in memory only** (at most 384 MB, oldest pieces first out). Nothing is written to disk, and when you leave the room it's gone. The owner's own copy plays straight from their file.
   - Guests connect to the host only, so a guest's video reaches the others **through the host**: the host reads the pieces from that guest and passes them on.
   - The person who added a video has to stay in the room for it to play.
8. Anyone in a video can play, pause and seek it, whether or not the host is watching. Everyone in that video follows.
9. If someone's stream falls behind the playback, **everyone in that video pauses** and sees a loading screen (other videos carry on):
   - Everyone else sees: *"<guest> is still loading… 63%. Please wait."*
   - That person sees: *"Loading from <owner>'s computer… 63%."*
   Everyone resumes together once there is enough buffered. Anyone else in the video can press **Start without <name>** if someone's connection dropped or they haven't opened it yet.
10. You can **remove** your own videos with the bin on their cards (it asks first). Hearth forgets the video and it leaves the room; **the file stays where it is**. Nobody can remove a video someone is watching; the bin says who's watching.
11. When the host ends the session, every guest goes back to the home screen. Nothing of anyone else's video stays behind, on disk or in memory.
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
| Room size | Up to **5 people**, the host included (`MAX_PEOPLE` in `net.rs`) | Every video passes through the host, so the host's upload is the limit: 4 guests streaming a ~5 Mbps video need ~20 Mbps up, which home fibre handles. A guest's video also uses that guest's upload once, to the host. Voice and sync are tiny (under 1 Mbps for five people). Guests connect to the host only (a star); the host forwards voice and mic on/off between them |
| Dropped connections | Ping every 2 s, lost after 8 s of silence | The guest reconnects by itself for up to a minute; the host keeps their seat for 90 s and lets that same device back in with no prompt. Everyone else stays connected. Playback holds for everyone until they're back (or the host starts without them), and streaming carries on |
| Videos | Linked where they are, never copied or converted | No disk space used and nothing to wait for. A video's ID is random, made when it's added; `videos.json` in the app's data folder lists each one's file, size and length, plus a small poster per video. A file that moved or changed size is **File missing** and is never served |
| Transfer | Hearth's own piece protocol on QUIC streams (1 MiB pieces) | Fetches exactly the pieces the player needs next and keeps about 32 MB ahead. QUIC already encrypts and checks every packet. The host asks the owning guest for pieces of a guest's video and passes them on |
| Memory cache | Up to **384 MB** of other people's pieces, oldest out first (`cache.rs`) | Seeking back and a second viewer of the same video don't fetch twice; cleared when you leave the room |
| Player | HTML5 `<video>` inside the app, custom controls | Full control over play, pause, seek, buffering and the sync overlay |
| Icons | [Phosphor Icons](https://github.com/phosphor-icons/homepage) (`@phosphor-icons/react`), **fill** weight only | MIT, free for commercial use, one consistent set. Rules in CLAUDE.md |
| Playing | Local HTTP range server in the Rust core (`127.0.0.1`, `stream.rs`) | The player asks for byte ranges; the core reads your own file, or serves someone else's pieces from memory, fetching them first |
| Sync | Host is the clock, one state per video | The host's app keeps every video that's on, with its play state and its people. Who is in which video comes from each person's status (twice a second), so a lost message never leaves anyone stuck. Every play/pause/seek goes through the host. Small drift is corrected by nudging playback speed, big drift by seeking |
| Voice | Mic captured in the WebView with Chromium echo cancellation, noise suppression and auto gain, Opus 32 kbps / 20 ms frames (WebCodecs), sent as **QUIC datagrams** on the same connection | Same voice processing as a Meet call (and it cancels the video sound the app plays), no extra native libraries, and datagrams are never queued behind video data or retransmitted late |
| Distribution | Installer `.exe` on GitHub Releases + Hearth's own signed updater (`update.rs`) | Friends and family download once, updates arrive automatically |

### Shared buffering rules

- Each side reports "seconds buffered ahead of the playhead" twice a second.
- If anyone in a video drops below **3 s**, the host pauses that video for everyone in it and shows the loading screen with the slow person's name and how much is ready. Other videos keep playing.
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
  3. **Room**: top bar with everyone's avatars, mic state and a **3/5** count, the invite with one **Copy invite** button, everyone's videos as poster rows tagged **Yours** or with whose they are, drag-and-drop to add your own (host or guest).
  4. **Player**: full screen, custom red controls, everyone's avatars and mic state, the shared loading overlay.

---

## Project layout

```
hearth-standalone/
  src/              React + TypeScript UI
  src-tauri/        Rust core (Tauri app)
    src/library.rs  your videos: where each file is, its poster, reading pieces
    src/cache.rs    other people's pieces, in memory only
    src/net.rs      iroh endpoint, host/join, reconnects, everyone's videos, piece protocol
    src/invite.rs   room invites (host's endpoint ID + room secret)
    src/stream.rs   local HTTP range server used by the player
    src/update.rs   automatic updates from GitHub Releases
    src/profile.rs  the user's name and avatar
  scripts/release.mjs  signs a release for the updater
```

App data (the list of your videos and where they are, small posters, your name, remembered people) lives in `%APPDATA%/Hearth Standalone`, apart from Hearth Server's `%APPDATA%/Hearth`. Set `HEARTH_DATA_DIR` to use another folder (handy for running two copies on one PC while testing).

## Installing

1. [Download the installer](#download) (or build it, [below](#building-the-installer)) and run it. It installs for the current user only, so no admin rights are needed.
2. Windows shows **"Windows protected your PC"** because the installer isn't code-signed yet. Click **More info → Run anyway** (once).
3. First launch: Hearth asks for your name and lets you pick an avatar.
4. The first time you host, Windows Firewall may ask to allow Hearth on the network. Allow it, otherwise others can't connect to you directly.
5. The first time you turn the mic on, Hearth asks for microphone permission.

### Building the installer

```
npm install
npm run tauri build
```

Output: `src-tauri/target/release/bundle/nsis/Hearth Standalone_<version>_x64-setup.exe`

### On an Android phone

Friends and family can join from an Android phone and watch a room's videos (it joins and watches; hosting and adding videos stay on computers). The GitHub Actions **Standalone** workflow builds the app and tests it on an Android emulator: the phone joins a room opened on the same machine, starts the video and checks it keeps playing in sync.

1. [Download the APK](#download) on the phone, or send it to the phone (WhatsApp, email, a cable).
2. Open it. Android asks once to allow installing apps from that source (the file manager or chat app it came from).
3. Open **Hearth**, pick a name, tap **Join** and paste the invite.

Notes:
- The phone streams the video through the host like everyone else, over Wi-Fi or mobile data (a full movie is roughly 1.5 to 4 GB of data).
- The screen stays on while Hearth is open. Tap the video to show or hide the controls; the back button closes the player.
- Videos the phone can play: MP4 (H.264) and WebM, as on the computer.
- The Android app doesn't update itself: a new version is a new APK, installed over the old one (your name and avatar stay).
- Released APKs are signed on the owner's computer with Hearth's Android key, kept outside the repository like the updater's key. The workflow's own `hearth-test.apk` is signed with a throwaway key for the emulator; it can't install over a released one.

The Android project (`src-tauri/gen/android`) comes from `npx tauri android init`, fitted by `scripts/android-setup.mjs` (microphone, Hearth's local player server on 127.0.0.1, screen kept on, system bars). Building it yourself needs the Android SDK and NDK: `npx tauri android build --apk --target aarch64`.

### Updates (automatic)

Updates are automatic and nobody has to accept anything. Hearth opens straight away without waiting for a check; a minute later, and every 30 minutes after that, it looks for a new version in the background (every 30 s while offline). A new version downloads by itself, with a small card in the bottom-left corner showing the progress bar, size, speed and time left (hidden while a video plays). A dropped connection pauses the download and it carries on by itself from where it stopped; a damaged download is thrown away and tried again at the next check. Once it's downloaded and checked, it installs right away, with a small progress window, and Hearth opens again by itself. Someone in a room is never cut off: the card says **"Hearth 0.3.0 is ready. It installs as soon as you leave the room."** and the install starts the moment they leave.

Where it looks: `hearth-standalone/latest.json` on `main` (`https://raw.githubusercontent.com/itsAbhinavS/Hearth/main/hearth-standalone/latest.json`), its own channel: the repository's latest release is Hearth Server's, which this app must never install. That file names the version, installer URL, size and SHA-256, signed with an ed25519 key. The public half is compiled into the app (`PUBLIC_KEY` in `update.rs`), so a release that isn't signed with the private key, or a file that doesn't match the hash, is never run, and an older version is never offered.

To publish a release:

1. Bump the version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json` (the updater compares versions, so it has to go up).
2. `npm run tauri build`
3. `node scripts/release.mjs sign "What changed, in a line or two"` writes `release/latest.json` and a copy of the installer.
4. On GitHub, **Releases → Draft a new release**, tag `standalone-v<version>` on `main`, attach the installer from `release/`, untick **Set as the latest release**, publish.
5. Commit `release/latest.json` as `hearth-standalone/latest.json` on `main`. Every copy picks it up within about 30 minutes (or a minute after it next opens) and installs it by itself.

The private key is in `~/.hearth/update-signing-key.pem` (made once with `node scripts/release.mjs keygen`). Keep a backup: without it no installed copy will take another update. It's never committed (`*.pem` and `release/` are ignored).

## Development

Requirements: Node 20+, Rust (stable, MSVC), Visual Studio C++ build tools, WebView2 (ships with Windows 11).

```
npm install
npm run tauri dev
```

The old web preview (`npm run build:web`, the same UI with hosting and joining switched off) is still in the code but no longer published: GitHub Pages serves Hearth web from `hearth-server-web/`.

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

On one PC streaming is instant, so the "still loading" screen never shows. Start the host copy with `HEARTH_THROTTLE_KBPS=450` to limit its upload and see the shared loading / resume behaviour.

Automated tests (the session test needs a sample video):

```
cd src-tauri
HEARTH_TEST_VIDEOS="C:/videos/sample.mp4" cargo test -- --nocapture
```

- `tests/library.rs`: adding a video copies nothing, the same file again only renames it, the list survives a restart, a moved file shows as missing and is never read, and removing a video leaves the file alone.
- `tests/scenarios.rs`: joining, refusing and reconnecting between several app cores at once (see Status).
- `tests/update.rs`: the updater against a local server: no release yet, same or older versions, forged or altered manifests, offline then back online, pause and resume with HTTP ranges, cancel, a dropped connection that resumes by itself, a damaged download that is thrown away and never run, a server that ignores ranges, a half-finished download from last time, and the automatic mode: no check before the first interval, installing with nobody pressing anything, waiting while someone is in a room, and retrying a damaged download.
- `tests/session.rs`: real end-to-end run over the internet with three people: the host and a guest each add a video, the third person sees both with whose they are, plays from the middle of the host's and all of the guest's (through the host), byte-identical to the files; every data folder stays under 64 KB; a removed video and a guest who leaves take their videos out of the room; sync and voice reach everyone; remembered-guest presence and rejoin without an invite (and no answer for strangers).

## Status (prototype)

Working:

- Custom window frame: no Windows title bar, Hearth's own top bar is the drag area with Windows-style minimize / maximize / close (they fade out with the player controls during a video), a slim floating scrollbar inset from the window edge (drag it or click the track), top bar turns solid on scroll
- One-line intro and name screen with an avatar picker on first launch, profile pop-up to rename yourself or change avatar at any time (shown to everyone in the room straight away), Netflix-style home, library with posters
- Add by drag and drop or file picker, with an **Add this video?** pop-up (poster, size, length, editable name, refused if it can't play) before anything is added; remove from Hearth with a confirm step (the file stays). Long names stay on one line and end in "…" everywhere (cards, player, toasts, pop-ups)
- Videos stay where they are: nothing copied, converted or downloaded; anyone in the room can add theirs
- Host with an invite (endpoint ID + room secret), join, host approval, online / offline status, "host ended the session"
- Failure handling, tested with real connections over the internet (`tests/scenarios.rs`): forged and old invites, a full room (5 people) and a sixth person, four people asking at the same moment, two people waiting for the last place, one guest dropping while the others carry on, a guest who never comes back, messages and voice reaching exactly the right people, renames and avatars reaching everyone mid-session and after a reconnect, cancelling while the host decides, double clicks on Host and Join, broken and silent connections that reconnect by themselves, the host closing the room or vanishing
- Sync tested under bad networks (`src/sync.test.ts`, `npm test`): skewed clocks, delay and jitter, lost messages, dropouts, everyone clicking at the same instant in rooms of up to 5, a guest dropping or leaving while the room waits, plus 40 random rooms (`FUZZ_SEEDS=300 npm test` for more)
- Streams like a YouTube video: playhead first, about 32 MB read ahead, held in memory only (384 MB at most)
- "<name> started <video>. Watch together?" prompt
- Synced play / pause / seek from anyone in the room, drift correction, shared loading screen with name and %, "Start without <name>" for anyone in the video; every video its own little room (several at once, walk in at the same spot)
- Remembered friends and family: every install keeps one permanent device key, so its iroh ID never changes. A remembered person joins straight from the Home screen with no invite or prompt. Live presence (online / hosting) over a separate small protocol that only answers trusted devices, checked every 15 s and pushed instantly when someone opens a room
- Voice chat: mic button in the room and the player (off until pressed, Windows / WebView asks for mic permission the first time), live level ring, speaking glow and a volume slider per person (click their avatar), the host forwards each voice to the others, ~60 ms jitter buffer that drops old audio so the delay never grows

- First released as Hearth [v0.2.0](https://github.com/itsAbhinavS/Hearth/releases/tag/v0.2.0); brought back as Hearth Standalone 0.2.1 (own name, data folder and update channel)
- Automatic updates: never holds up opening Hearth, checks its own `latest.json` a minute after launch and every 30 minutes (every 30 s while offline), downloads and installs by itself with a progress card in the corner, waits until you leave a room, signed and hash-checked before the installer runs

Not done yet:

1. Subtitles
2. Play formats the window can't (MKV with other codecs, AVI) without converting them
3. Code-sign the installer, so Windows stops showing "Windows protected your PC"
