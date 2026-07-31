# ROM Manager

A desktop app for organizing an **ES-DE–style ROM library** and its metadata — scan a
folder of ROMs, browse it in a fast three-pane UI, enrich it with artwork and metadata
scraped from **ScreenScraper**, verify your **BIOS**, **launch games** in RetroArch or
your own emulator, and **export** the whole thing (or just the difference) to an SD card
for **ES-DE** or a **muOS** handheld.

Built with **Angular 22** in the renderer and **Electron** in the shell, with every
filesystem operation behind a typed, sandboxed IPC boundary. Windows is the primary
target.

> **Everything except scraping works fully offline.** The scraper is optional; the app
> never blocks on the network, and it never downloads or hosts BIOS or emulator binaries —
> it only organizes files you already own and fetches RetroArch/cores from libretro at
> your request.

---

## Table of contents

- [Feature guide](#feature-guide)
- [Installing (from GitHub Releases)](#installing-from-github-releases)
- [First run — a quick start](#first-run--a-quick-start)
- [The library layout it expects](#the-library-layout-it-expects)
- [Settings & configuration](#settings--configuration)
- [Building from source](#building-from-source)
- [Developing](#developing)
- [Architecture in brief](#architecture-in-brief)
- [Troubleshooting](#troubleshooting)
- [Legal & licensing](#legal--licensing)

---

## Feature guide

### The three-pane browser
Systems on the left, a virtualized game grid in the middle, per-game details on the
right — built to stay smooth at full-console-set scale (thousands of ROMs per system).

```
┌──────────────┬───────────────────────────────────┬────────────────────┐
│  SYSTEMS     │  GAME GRID                        │  DETAILS           │
│              │  ┌────────┐ ┌────────┐ ┌────────┐ │  ┌──────────────┐  │
│ Game Boy (2) │  │ cover  │ │ cover  │ │ cover  │ │  │  large art   │  │
│ GBA     (19) │  └────────┘ └────────┘ └────────┘ │  └──────────────┘  │
│ GBC      (4) │  ┌────────┐ ┌────────┐ ┌────────┐ │  Golden Sun        │
│ SNES     (9) │  │ cover  │ │ cover  │ │ cover  │ │  RPG · 1 player    │
│              │  └────────┘ └────────┘ └────────┘ │  Camelot, 2001     │
│              │  [art: covers ▾] [search] [sort ▾]│  ★★★★☆  description │
└──────────────┴───────────────────────────────────┴────────────────────┘
```

- **System list** shows only systems that actually contain ROMs, each with its game
  count and an "unscraped" badge.
- **Game grid** with a switchable tile image (covers, 3D boxes, miximages, screenshots,
  title screens, marquees), text search, sort (name / release date / recently scraped /
  missing-art-first), filters (favorite, hidden, unscraped, missing art), and
  ctrl/shift **multi-select** that drives batch scrape and batch export.
- **Details pane** with large artwork and a thumbnail strip (including video playback and
  a "open manual" action), every gamelist field editable in place, and a technical
  section (path, size, CRC32, scrape-match state).

### Fast startup, index-backed
The filesystem is scanned **once** into a persisted JSON index; after that the UI renders
from the index instantly and a **background rescan** diffs the disk and patches the grid
in place ("+3 games, −1 removed") without losing your selection or scroll. Hashes and
parsed metadata are cached in the index, so re-scanning and re-scraping never redo
expensive work. Incremental / per-system / full-rebuild rescans are all available.

### ES-DE metadata editing
Every `gamelist.xml` field is editable — name, sort name, description, genre, players,
rating, release date, developer, publisher — plus `favorite` / `hidden` / `kidgame`
flags. Writes are **atomic** (temp file + rename, with a `.bak`), preserve unknown
elements and the file's own formatting, and keep everything ES-DE reads. Anything you
edit by hand is remembered so a later "overwrite" scrape won't stomp it.

### ScreenScraper scraping
- **Hash-first matching:** CRC32 + file size (read straight from a `.zip`'s central
  directory, no decompression), falling back to a filename search; ambiguous games go to
  a **Needs attention** list where you can pick the match by hand.
- **Region/language aware:** inferred from the filename tags (`(Japan)`, `(Europe)`,
  `(USA)`), with a configurable fallback chain; text prefers English.
- **You choose the media:** the scrape dialog lists every media type ScreenScraper offers
  for that game; your selection is remembered as the default.
- **Fill-gaps by default:** existing fields and existing media files are never
  overwritten — only what's missing is fetched. Explicit "re-scrape and overwrite" and
  "replace this artwork" are available as deliberate actions.
- **Batch scrape** across a selection or a whole system runs as a cancellable task with
  per-game progress, respecting ScreenScraper's thread/quota limits with backoff.
- Your ScreenScraper **member account is optional** (it just raises your quota) and is
  stored **encrypted** via Windows DPAPI, never in plain text, never logged.

### Artwork management
Pick a different image from the scraper's results for any slot, drop in / browse for a
local file (copied into the right `Data/<system>/<type>/` folder under the correct name),
or delete a single media file.

### Normalize display names
Turn raw dump filenames into clean titles — `Legend of Zelda, The (USA) [!]` →
`Legend of Zelda, The` — for one game or in a batch with a `current → proposed` preview
table. It edits only the display **name**, never renames files or moves art, and is a
single undoable edit. Multi-disc markers like `(Disc 1)` are preserved.

### Add games (import)
Point it at ROM files, a folder, or a drag-and-drop — one or thousands — and it copies or
**extracts them into the library** under the right system:
- Detects the target system by extension (overridable), asking only when ambiguous.
- Extracts **`.zip` / `.7z` / `.rar`** (RAR read-only), keeping disc sets (`.cue`+`.bin`,
  `.gdi`, `.ccd`) together as one game and splitting multi-ROM packs into separate games.
- **Verifies CRCs**, guards against zip-slip, skips content-duplicates (matching CRC
  already in the library), and offers skip / rename / overwrite on name collisions.
- The source is **copied, never modified**; the import is transactional per game and
  shows a full **preview before touching disk**.

> `.zip` extraction is in-process (no external tool). `.7z` / `.rar` need the bundled
> 7-Zip console — see [Building from source](#building-from-source).

### BIOS inventory & verification
BIOS/firmware images are identified by **content hash (MD5 + size)** against a bundled
known-BIOS table (hashes and metadata only — **never** the copyrighted bytes), and
reported as **coverage per system**: present / misnamed / bad / missing, with region sets
and multi-file requirements handled. Import a BIOS under its canonical name, fix a
misnamed file, or remove unknown/bad ones — all guarded to the BIOS folder. The app never
downloads BIOS.

### Play — launch games
A **Play** action on any game runs it in an emulator:
- **Managed RetroArch (default, zero-setup):** downloaded on demand from the official
  libretro buildbot into an app-managed folder (never bundled or redistributed), with the
  recommended libretro core per system fetched automatically. The app points RetroArch's
  `system_directory` at your library's `BIOS/` folder and **warns before launch** if a
  required BIOS is missing.
- **Already have RetroArch?** *Settings ▸ Emulators ▸ **Use an existing install…*** takes
  your own `retroarch.exe`, checks it, reads its `cores/` folder, and offers a core only
  for the systems it does not already cover — an install with `nestopia` is never handed
  `mesen`. You pick the core per system (including one your install has that the app's
  table has never heard of), and it says what it will do before it does it: *"7 systems
  need a core · 5 downloads · ~180 MB"* — five, not seven, because one core often serves
  several systems. **Check cores** re-runs that audit whenever your install or your
  library changes.
  Three guarantees when it writes into an install you own: **only the `cores/` folder**,
  **never over an existing core** unless you tick *Replace*, and your `retroarch.cfg`,
  playlists, saves and thumbnails are **never read or written** — the app has always
  passed its own settings with `--appendconfig`. A read-only install (the usual
  `C:\Program Files` case) still launches games; it just says so and offers to put new
  cores in the app-managed install instead.
- **Custom emulator:** point at any `.exe` on your machine with a `%ROM%` argument
  template (the ES-DE/LaunchBox convention).
- A **"Prepare launching"** batch can pre-download RetroArch and every present system's
  core ahead of time. Clean exits optionally bump `playcount` / `lastplayed`.

### Export — ES-DE and muOS
Produce a package another device can read directly, containing **ROMs + media +
gamelists** (+ optional BIOS):
- **ES-DE format** — the standard `Roms/` · `Data/<type>/` · `gamelists/` tree.
- **muOS format** — the layout cheap ARM handhelds read (Anbernic RG35XX/40XX, TrimUI,
  Miyoo Flip…): `ROMS/` plus a `MUOS/info` catalogue, with folder names resolved through
  muOS's own alias index so cores auto-assign and artwork lands, a favourites collection,
  and a **preflight** that flags the format's silent failure modes before the copy.
- **Scope:** whole library, selected systems, or a hand-picked selection (e.g. favorites).
- **Target:** a folder / SD card, or a zip archive. Cancellable, with progress and a
  written/skipped/bytes summary; existing files skipped by default.

### Sync into an existing card
Point an export at a card you populated last month and **"Sync to card"** scans it first,
resolves where each kind of file already lives, shows a `181 of 512 games are new`
confirmation, and writes **only the difference** into the card's own folders — no blind
re-copy, no clobbering. Works for both ES-DE and muOS layouts.

### Portable mode
Run the `…-portable.exe` and the app keeps **all of its data beside the executable**
(`ROM Manager Data/`) — index, settings, encrypted scraper account, thumbnail cache, and
even the managed RetroArch install — so a USB stick carries its own configuration. If the
folder isn't writable it falls back to `%APPDATA%` and tells you. (Your ROM library itself
is never relocated.)

### Safe by design
No destructive filesystem action without an explicit confirmation that names the exact
files; all writes are atomic; file operations roll back on partial failure; a corrupt
gamelist or unreadable file degrades that one entry, not the app.

---

## Installing (from GitHub Releases)

**Requirements:** Windows 10 or 11, 64-bit. No runtime dependencies — Electron ships its
own Chromium and Node.

1. Go to the [**Releases**](https://github.com/DinShub/rom-manager/releases) page and open
   the latest release.
2. Download **one** of the two Windows builds:

   | Build | File | Use it when |
   | --- | --- | --- |
   | **Installer** | `ROM-Manager-<version>-x64-setup.exe` | You want a normal install with a Start-menu entry, and an app that keeps itself up to date. Data lives in `%APPDATA%\rom-manager`. |
   | **Portable** | `ROM-Manager-<version>-x64-portable.exe` | You want a single self-contained `.exe` (USB stick, no install). All data lives in a `ROM Manager Data\` folder **beside the exe**. |

   (A release also carries `latest.yml` and a `.blockmap` — the update feed the installed
   build reads. You never download those by hand.)

3. **Installer:** run the `…-setup.exe`. It's a per-user install and lets you choose the
   install directory. **Portable:** just run the `…-portable.exe` — no installation.

> **Windows SmartScreen:** unless the build is code-signed, SmartScreen may warn about an
> unrecognized app. Choose **More info → Run anyway**. This is expected for unsigned
> open-source builds.

### Updating

**Installer build — it updates itself.** The app checks GitHub for a new release shortly
after it starts and every six hours after that, and tells you in the header when one is
out. Nothing is downloaded until you press **Download**, and nothing is installed until
you press **Restart now** — an update never interrupts a running scan, scrape, export or
game, and says so if you try. If you download one and never restart, it installs the next
time you close the app. The switch lives in *Settings ▸ Updates*, and dismissing a banner
means that version never asks again (a newer one will).

What is and is not verified: the download is HTTPS from `github.com` and its **sha512 is
checked against the feed** before anything runs, so a corrupted or truncated download is
discarded. The build is **not code-signed**, so there is no Authenticode check — which
means whoever can publish a release to this repository can ship code to every installed
copy. That is already true of the manual download above; the updater automates that trust
rather than widening it.

**Portable build — replace the exe.** The portable exe is deliberately *notify-only*: it
tells you a release is out and links to it, and never downloads or installs anything.
Download the new `…-portable.exe` and put it where the old one was; the `ROM Manager Data\`
folder beside it is untouched. (Running the *installer* from a portable copy would install
a second, separate app and split your data across two locations, so the app will not do
it for you.)

**Uninstalling:** use *Apps & features* (installer build) or just delete the exe
(portable). App data in `%APPDATA%\rom-manager` (or the portable data folder) can be
deleted by hand; your ROM library is never inside it and is never touched.

---

## First run — a quick start

1. **Launch the app.** You'll land on the welcome screen.
2. **Choose your library root** — the folder that contains a `Roms/` directory (see the
   [layout](#the-library-layout-it-expects) below). The choice is remembered, and recent
   roots are offered next time.
3. The app **scans** the library (with a live progress indicator on first run) and opens
   the three-pane browser. Pick a system on the left to see its games.
4. **Browse and edit** — click a game to see its details; edit any field in place.
5. *(Optional)* **Sign in to ScreenScraper** in Settings to raise your quota, then select
   games and **Scrape** to pull metadata and artwork. It works without an account too, at
   the base quota.
6. *(Optional)* **Add games** from the library header to import ROMs/archives, check
   **BIOS** coverage, set up **Play**, or **Export** to a card.

If the app is opened in a plain browser tab (dev mode, no Electron), desktop features are
disabled and the UI says so instead of failing.

---

## The library layout it expects

ROM Manager reads and writes the **ES-DE (EmulationStation Desktop Edition)** convention,
so anything it writes stays directly consumable by ES-DE:

```
<library root>/
├── Roms/                       ROM files, one folder per system   (required)
│   └── gba/
│       ├── systeminfo.txt      ES-DE system descriptor (identity, extensions, platform)
│       ├── Golden Sun (USA, Europe).gba
│       └── Pokemon - Emerald Version (USA, Europe).gba
│
├── Data/                       == ES-DE "downloaded_media"        (created on demand)
│   └── gba/
│       ├── covers/      Golden Sun (USA, Europe).png
│       ├── screenshots/ …
│       ├── videos/      Golden Sun (USA, Europe).mp4
│       └── manuals/     Golden Sun (USA, Europe).pdf
│
├── gamelists/                  written by the app                 (created on demand)
│   └── gba/gamelist.xml
│
└── BIOS/                       emulator BIOS — inventory & verify  (optional)
    ├── scph5501.bin
    └── …
```

- Only **`Roms/`** is required to open a library. `Data/`, `gamelists/`, and `BIOS/` are
  created as needed.
- A game's **ROM, its media, and its gamelist entry are joined by filename-without-
  extension** (matched case-insensitively on Windows).
- `systeminfo.txt` (written by ES-DE) is the authoritative source of system identity;
  when it's missing the app falls back to a built-in system table.
- The gamelist location is configurable — it can sit in `gamelists/`, beside the ROMs, in
  `Data/`, or a custom folder.

---

## Settings & configuration

Everything lives in one **Settings** dialog:

- **Library root** and recent roots; optional live **watch** for on-disk changes.
- **Gamelist location** — `gamelists/`, `Roms/<system>/`, `Data/<system>/`, or a custom
  folder.
- **ScreenScraper account** — your member id/password (optional; stored encrypted),
  with a **Test connection** button.
- **Default scrape media** — which media types a scrape downloads by default.
- **Region preference** — the fallback region chain for scraping.
- **BIOS folder** — defaults to `<root>/BIOS`, can point anywhere (a BIOS set is often
  shared across libraries).
- **Emulators** — default kind (managed RetroArch vs custom), the RetroArch folder,
  **Use an existing install…** / **Check cores** (audit your own RetroArch and fill only
  its gaps), per-system overrides, and **Prepare launching** (pre-download everything).
- **Thumbnail cache** — location and a "clear cache" action.
- **Updates** — the current version, an automatic-check switch, when it last looked, and
  **Check now** (installer build; the portable build links to Releases instead).

App data locations:

| Mode | Location |
| --- | --- |
| Installed / dev | `%APPDATA%\rom-manager\` (index, `settings.json`, encrypted scraper account, thumbnails, logs, managed RetroArch) |
| Portable | `ROM Manager Data\` beside the `…-portable.exe` |

---

## Building from source

Want to build the app yourself? Here's the complete path from a fresh clone to a packaged
installer.

### Prerequisites

| Tool | Version | Notes |
| --- | --- | --- |
| **Node.js** | 20.19+ or 22+ (an LTS release recommended) | Bundles npm. |
| **npm** | 10+ (repo pins `npm@11.17.0` via `packageManager`) | Comes with Node. |
| **Git** | any recent | To clone. |
| **OS** | **Windows 10/11** for packaging | The app targets Windows; `electron-builder` produces Windows installers and the bundled 7-Zip binaries are Windows executables. Dev/tests run cross-platform. |

### 1. Clone and install

```bash
git clone https://github.com/DinShub/rom-manager.git
cd rom-manager
npm install
```

### 2. Run it in development

```bash
npm run desktop        # builds the Electron main/preload, starts ng serve, and
                       # opens Electron pointed at the dev server (hot reload)
```

Other entry points:

```bash
npm start              # renderer only, in a plain browser (desktop features disabled)
npm run desktop:prod   # a full production build, then Electron
```

That's enough to build and run everything **except** two optional, author-supplied
extras — `.7z`/`.rar` import and the ScreenScraper scraper. Set those up next if you need
them.

### 3. (Optional) Bundle the 7-Zip console — for `.7z` / `.rar`

Plain `.zip` import and export work out of the box (in-process zlib). Extracting **`.7z`
and `.rar`** archives — and unpacking the managed RetroArch `.7z` build — needs the 7-Zip
**console** binaries, which are **not committed** (redistributable but large and
version-specific). Add them per build machine:

```
resources/7-Zip/
├── 7z.exe
└── 7z.dll
```

Get them from the official [7-Zip](https://www.7-zip.org/) "extra" package or your local
7-Zip install. At runtime the app also honours a `ROM_MANAGER_7ZIP` env var or a
`7z`/`7za` on your `PATH`. Without them, `.zip` still works — only `.7z`/`.rar` are
affected.

### 4. (Optional) Embed a ScreenScraper developer key — for scraping

The **developer key** identifies *ROM Manager itself* to ScreenScraper (it is the app
author's secret, **not** something a user types in). It's injected into the bundle at
**build time** and never committed. Provide it either way:

- **Env vars** (recommended for CI):
  ```bash
  SCREENSCRAPER_DEVID=...  SCREENSCRAPER_DEVPASSWORD=...  npm run build
  ```
- **A gitignored local file** `screenscraper.dev.json` in the repo root:
  ```json
  { "devid": "your-dev-id", "devpassword": "your-dev-password" }
  ```

A build with **neither** compiles fine and simply ships with the scraper **disabled** —
every other feature works. (End users never enter this key; they optionally enter their
own ScreenScraper *member* account in Settings, which is separate.)

### 5. Build and package

```bash
npm run build            # renderer (ng build) + main/preload (typecheck + esbuild bundle)

npm run package          # → Windows installer AND portable exe, into release/
npm run package:portable # → portable exe only
npm run package:dir      # → unpacked build (fast smoke test, no installer)
```

Artifacts land in **`release/`**:

```
release/
├── ROM Manager-<version>-x64-setup.exe       the NSIS installer
└── ROM Manager-<version>-x64-portable.exe     the self-contained portable build
```

(The version comes from `package.json`; app id `com.dinshub.rommanager`, icons from
`build/icon.ico`.) These `release/` outputs are what you'd attach to a GitHub Release.

### Automated releases (GitHub Actions)

The repo ships a workflow — [`.github/workflows/release.yml`](.github/workflows/release.yml) —
that builds the Windows installer + portable exe and publishes them to a GitHub Release.
It runs when you **push a tag** like `v1.2.3` (and can also be run manually from the
**Actions** tab, with an optional tag input; every run uploads the exes as workflow
artifacts, tag runs additionally cut a Release). The workflow stages the 7-Zip binaries
from the runner automatically, so no committed binaries are needed.

Cutting a release is just:

```bash
git tag v1.2.3
git push origin v1.2.3
```

The tag drives the version stamped into the artifact filenames.

**Every release must carry three assets** — the workflow uploads all three:

| Asset | Why |
| --- | --- |
| `ROM-Manager-<version>-x64-setup.exe` | The thing that gets installed. |
| `latest.yml` | **The update feed** — version, file name, sha512, size. Without it the installed build has nothing to check, and no copy of the app ever updates. Not optional. |
| `…-setup.exe.blockmap` | Differential download: a patch update fetches a few MB instead of ~100. Optional — a missing blockmap silently falls back to the full file. |

Artifact names are deliberately **space-free** (`ROM-Manager-…`), because electron-builder
writes the space-free name into `latest.yml` while GitHub rewrites spaces in uploaded
asset names — so a name with a space in it makes the updater ask for a file that is not
there. One name, no transformation to get wrong.

The portable exe is *not* in the feed (`latest.yml` lists the setup only), which is why the
portable build is notify-only. `--publish never` stays on the electron-builder call: the
workflow's own release step owns publishing, so electron-builder must not create a
competing draft beside it.

Configure these **repository secrets** first (*Settings ▸ Secrets and variables ▸ Actions*):

| Secret | Required? | Purpose |
| --- | --- | --- |
| `SCREENSCRAPER_DEVID` | Optional | ScreenScraper developer id, embedded so the released app can scrape. Omit → scraper disabled in that build. |
| `SCREENSCRAPER_DEVPASSWORD` | Optional | The developer key's password (pair with the id above). |

`GITHUB_TOKEN` is provided automatically — no setup needed. The build is **unsigned**
(no code-signing secrets), so users get a one-time SmartScreen prompt.

---

## Developing

### Scripts

| Command | What it does |
| --- | --- |
| `npm run desktop` | Dev: build main/preload, `ng serve`, launch Electron (`--dev`) |
| `npm start` | Renderer only, in a browser tab |
| `npm run build` | Full build: renderer + typecheck + bundle main/preload |
| `npm run watch` | `ng build --watch` (development configuration) |
| `npm test` | Unit tests (Vitest, via `ng test`) — **700+ tests** |
| `npm run typecheck:electron` | Type-check the Electron/main sources |
| `npm run package` / `:portable` / `:dir` | Package the Windows builds |

### Project layout

```
electron/            main process + preload (TypeScript, bundled by esbuild)
  archive/           7-Zip wrapper + in-process zip extraction
  library/           scan / index / import / export stores and tasks
  scrape/            ScreenScraper client, dev-key injection
src/
  shared/            contract shared by both processes — Node-free, unit-tested:
                     IPC types, system/BIOS/muOS tables, plan functions, gamelist XML
  app/
    core/            renderer IPC clients, index-backed library store, services
    pages/           lazy-loaded routes: welcome + the three-pane browser and its dialogs
scripts/             build helpers (build-electron.mjs, table generators)
resources/7-Zip/     bundled extractor (binaries added per machine; see above)
build/               packaging resources (icons)
```

### Testing

Unit tests run on **Vitest** and cover the pure logic in `src/shared/**` (system
resolution, import/export/muOS/sync planners, gamelist XML round-tripping, name
normalization, BIOS coverage, region logic) plus renderer stores and components. The
testing boundary is deliberate: **logic lives in `src/**` where tests reach it; the
`electron/**` layer stays thin.**

```bash
npm test                      # watch/run the suite
npm run typecheck:electron    # type-check the main process
```

---

## Architecture in brief

- **Angular 22** renderer — standalone components, every route lazy-loaded, `OnPush`
  change detection, signals for state. UI on **Spartan/helm** (`@spartan-ng`) +
  **Tailwind v4**, dark theme with a retro-arcade accent layer.
- **Electron** shell — all filesystem, hashing, and HTTP work lives in the main process.
  `contextIsolation` on, `nodeIntegration` off, sandboxed preload; the renderer never
  gets raw `fs`.
- **Typed IPC boundary** — channels, payloads, and the error shape live in
  `src/shared/ipc/contract.ts`, imported by *both* processes, so a channel can't be added
  on one side only and the preload allow-list is proven complete at compile time. Calls
  return an `{ ok: true, value } | { ok: false, error }` envelope rather than rejecting.
- **Cancellable tasks** — scan, scrape, import, export, and downloads run out of process
  and stream progress events, observed as signals in the renderer via `TaskService`.
- **The library index** — a JSON snapshot in `userData`, owned by the main process, that
  the renderer reads from exclusively; the filesystem is touched only by scans, writes,
  and image loads.

---

## Troubleshooting

<details>
<summary><strong>"Desktop features are disabled" / the app looks like a plain web page</strong></summary>

You're running the renderer in a browser (`npm start`) with no Electron shell, so
`window.romManager` is absent. Use `npm run desktop` for the full app.
</details>

<details>
<summary><strong>Scraping is greyed out / unavailable</strong></summary>

The build has no embedded **developer key**. That key is injected at build time (step 4 of
[Building from source](#building-from-source)); official release builds include it. A
source build without `SCREENSCRAPER_DEVID`/`DEVPASSWORD` (or `screenscraper.dev.json`)
ships with the scraper disabled by design. Your personal ScreenScraper *member* account
is separate and doesn't enable scraping on its own.
</details>

<details>
<summary><strong>Can't import <code>.7z</code> or <code>.rar</code> (but <code>.zip</code> works)</strong></summary>

The 7-Zip console binaries aren't present. Add `7z.exe` + `7z.dll` to `resources/7-Zip/`,
set `ROM_MANAGER_7ZIP`, or put `7z`/`7za` on your `PATH` (step 3 of
[Building from source](#building-from-source)).
</details>

<details>
<summary><strong>Windows SmartScreen blocks the download/run</strong></summary>

Unsigned builds trigger SmartScreen. Choose **More info → Run anyway**. If you build from
source yourself, the exe is your own.
</details>

<details>
<summary><strong>My library doesn't show up / no systems listed</strong></summary>

The root must contain a `Roms/` folder with at least one **ROM file** in a system
subfolder (empty placeholder folders and media-only systems are intentionally hidden). See
[the expected layout](#the-library-layout-it-expects).
</details>

---

## Legal & licensing

- **BIOS images are never downloaded, bundled, or hosted.** The app identifies and
  organizes files you already own; its known-BIOS table ships **hashes and metadata only**.
- **RetroArch and libretro cores are never redistributed.** They're downloaded on demand,
  at your initiative, from the official libretro buildbot into an app-managed folder.
- **ScreenScraper** metadata/artwork is fetched under ScreenScraper's terms; a member
  account is optional and only raises your quota. Credentials are stored encrypted (Windows
  DPAPI) and redacted from all logs.
- **7-Zip** (used for `.7z`/`.rar` and RetroArch extraction) is licensed under the GNU
  LGPL with an unRAR-license restriction on the RAR code; the app only *extracts* RAR
  archives, never creates them.

No open-source license file is currently included in this repository, so the source is
"all rights reserved" by the author by default. If you intend to redistribute or fork it,
open an issue or add a `LICENSE` to clarify terms.
