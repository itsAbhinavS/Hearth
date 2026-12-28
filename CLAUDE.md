# Hearth

Hearth is for friends and family in different places to watch videos (movies, shows, clips, anything) in sync, with voice chat. This repository holds two apps, each in its own folder with its own README.md and CLAUDE.md (Claude Code reads that one too when working in the folder):

- `hearth-server-web/`: **Hearth Server** (Tauri desktop app for Windows, macOS and Linux; one person runs it and shares its token) and **Hearth web** (the browser app on GitHub Pages; everyone joins with the token). The current Hearth, released as v0.3.0 onwards.
- `hearth-standalone/`: **Hearth Standalone**, the original peer-to-peer app for Windows, plus an Android app that joins and watches (Hearth up to v0.2.0, restored from commit 2de6c72). Everyone installs it; every video streams over iroh straight from the file of whoever added it (nothing copied or downloaded), through the host, with n0's public relays when a direct connection fails.

They are separate projects: each has its own `package.json`, `node_modules`, `src-tauri` and `scripts`, so run every npm, cargo and node command inside the folder. Never import code from one into the other. They must keep apart on one computer: Hearth Standalone has its own product name and identifier (`com.abhinavsatheesh.hearth.standalone`), data folder (`%APPDATA%/Hearth Standalone`) and update channel (`hearth-standalone/latest.json` on main), and Hearth Server's updater reads the repository's latest GitHub release, so a Standalone release must never be marked latest.

## Icons: Phosphor only, Fill weight only

- Get every icon from **Phosphor Icons**: https://github.com/phosphor-icons/homepage (MIT, free for commercial use). The site is https://phosphoricons.com.
  - In code, use the npm package that site uses: `@phosphor-icons/react`.
- Always use the **fill** weight. Never use thin, light, regular, bold or duotone.
- Import icons only from `src/icons.ts`, never straight from the package. To use a new icon, add it to the export list in `src/icons.ts` first.
- `src/main.tsx` wraps the app in an `IconContext` with `weight: "fill"`, size `1.15em` and `currentColor`, so icons take on the text size and colour around them. Don't pass `weight` to individual icons.
- No emoji or Unicode symbols used as icons (▶, ❚❚, ⛶, 🎙️ and so on).
- Two things aren't Phosphor. One is Hearth's own heart shield (vector in `src-tauri/app-icon.svg`, traced from `app-icon.png`), drawn beside the wordmark by `src/components/Logo.tsx`. Use `<Logo />` wherever the name appears.
- The other is the three window buttons in `WindowControls.tsx`. They copy Windows' hairline minimize / maximize / restore / close glyphs, which Phosphor's fill weight can't draw.
- The app icon (exe, taskbar, Start menu, installer) is `src-tauri/app-icon.png` (1024 px): the red heart shield with a soft red glow on a dark rounded tile. After changing it run `npx tauri icon src-tauri/app-icon.png`, delete the `icons/android` and `icons/ios` folders it adds (Hearth Server is desktop only; Hearth Standalone's Android icons are the `mipmap-*` folders it writes into `src-tauri/gen/android`), and `touch src-tauri/build.rs` before building, or Cargo keeps the old icon inside `hearth.exe`.
- To find an icon, search phosphoricons.com and use its PascalCase name, e.g. `Play`, `Microphone`, `ArrowsOutSimple`.

## Wording

- Hearth is for **friends and family**. Never write "partner" (or couple / lover) in UI text, comments or docs: use the person's name, or "friends and family".
- Hearth plays **any video**, not only movies. Say "video", "clip" or "library" in UI text, comments and docs ("My videos", "Drop a video or clip here"). `MovieInfo` and `movieId` are code names and stay.

## Rules

- Keep files LF (`.gitattributes` sets this). `core.autocrlf` is on for this machine.
- Publishing a release (or, for Hearth Standalone, its `latest.json` on main) updates every installed copy by itself within about 30 minutes, so only do it when the owner asks. Each folder's CLAUDE.md has its release steps.
- Launch any test browser muted (`--mute-audio`).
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
  - UI → Rust: in hearth-server-web only Hearth Server calls Rust, through `src/server/native.ts`; in hearth-standalone the UI calls Rust through `src/api.ts`. Both use `invoke("snake_case")`. To go from a call such as `native.serverState` to the Rust side, run `graphify def server_state`; every `#[tauri::command]` is in that folder's `src-tauri/src/lib.rs`.
  - Rust → UI: events go from `emit("event-name")` in Rust to `on("event-name")` in the UI. Grep for the event-name string.
- Read `graphify-out/GRAPH_REPORT.md` only for a broad architecture review, or when query/path/explain don't give enough context.
- After changing code, run `graphify update .` (about 5 s, no API cost). If `graphify-out/` is missing, e.g. in a fresh clone, build it:
  ```
  uv tool install graphifyy
  GRAPHIFY_BACKEND=none graphify extract . --code-only --cargo && graphify cluster-only . --no-label
  ```
- Never run `graphify extract` without `--code-only`: it would send the README and docs to an LLM. Never add the hosted graphify MCP or Graphify Cloud, which upload the code.
- Skill: `/graphify` runs the graphify skill in `.claude/skills/graphify/SKILL.md`.
