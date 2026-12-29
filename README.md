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
- [Syncing saves with a handheld](#syncing-saves-with-a-handheld)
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
  **never over an existing core** unless you tick *Replace*, and **nothing else of yours
  is ever written** — your `retroarch.cfg` included. The app passes its own settings with
  `--appendconfig`, which leaves that file alone. It does *read* it, so that an install
  which keeps its cores or its system files somewhere non-standard is understood rather
  than assumed; your playlists, saves and thumbnails are neither read nor written.
  A read-only install (the usual
  `C:\Program Files` case) still launches games; it just says so and offers to put new
  cores in the app-managed install instead.
- **Custom emulator:** point at any `.exe` on your machine with a `%ROM%` argument
  template (the ES-DE/LaunchBox convention).
- A **"Prepare launching"** batch can pre-download RetroArch and every present system's
  core ahead of time. Clean exits optionally bump `playcount` / `lastplayed`.

### Export — ES-DE and muOS
Produce a package another device can read directly, containing **ROMs + media +
gamelists** (+ optional BIOS):
- **ES-DE format** — `Roms/` plus an `ES-DE/` folder holding `downloaded_media/<system>/<type>/`
  and `gamelists/`, which is where ES-DE itself keeps them. In **Cocoon**, choose that `ES-DE`
  folder under *Settings → Library & Data → ES-DE Integration* and start the sync.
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

### Syncthing without its web page
The **Syncthing** tab shows every device and folder your Syncthing has, live: who is connected, what
is up to date, and which files would not sync and why. Add a device or a folder, answer requests
from other devices, choose who gets what, give devices nicknames, pause, rescan or remove. Each
device, each folder and this PC has its own settings. It works with the Syncthing you already run
and with any device on the other end, and removing a folder there never deletes its files.

**Manage another machine** adds a second Syncthing to the same tab, such as a Raspberry Pi that holds
the saves for everything else. It needs that machine's address and API key, and its Syncthing has to
accept connections from the network (set a user and password first, then listen on `0.0.0.0:8384`).
The key is stored encrypted, sent only over HTTPS, and only to the machine it was added for.

### Saves that follow you between PC and handheld
Managed launches write save files and savestates in **muOS's exact layout**, so
[Syncthing](https://syncthing.net/) can keep them identical to your handheld's over WiFi — beat a
boss at the desk, carry on from the train. muOS ships Syncthing built in, so there's nothing to
install on the handheld. **Settings → Saves & sync** finds Syncthing, sets the shared folder up
the right way (both directions, old copies kept), pairs the handheld from its SD card, and pushes
your save the moment you quit a game instead of up to an hour later. It also catches the failure
nobody notices: two devices saving under **different core names**, which syncs perfectly and never
meets. See [**Syncing saves with a handheld**](#syncing-saves-with-a-handheld) — which works by
hand too, if you'd rather.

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

- A folder or card written by the **ES-DE export** opens as a library too: when `Data/` and
  `gamelists/` are absent or empty and there is an `ES-DE/` folder, the app reads and writes
  `ES-DE/downloaded_media/` and `ES-DE/gamelists/` instead.
- Only **`Roms/`** is required to open a library. `Data/`, `gamelists/`, and `BIOS/` are
  created as needed.
- A game's **ROM, its media, and its gamelist entry are joined by filename-without-
  extension** (matched case-insensitively on Windows).
- `systeminfo.txt` (written by ES-DE) is the authoritative source of system identity;
  when it's missing the app falls back to a built-in system table.
- The gamelist location is configurable — it can sit in `gamelists/`, beside the ROMs, in
  `Data/`, or a custom folder.

---

## Syncing saves with a handheld

Beat a boss on the PC, pick up the handheld on the train, and your save is on the wrong machine.
[Syncthing](https://syncthing.net/) fixes that: it keeps a folder on your PC identical to a folder
on the handheld, continuously, over your own WiFi. No server, no account, no cloud.

**Settings → Saves & sync** does most of this for you: it finds Syncthing, sets the shared folder
up the right way, and pairs the handheld from its SD card. **If you already sync your saves, it
notices and offers to use the folders you have** rather than making new ones — nothing moves and
the device stays paired. What follows is the same thing by hand; worth reading anyway, because the
one step everyone gets wrong is explained here. About fifteen minutes once.

> **Why this is easy on muOS specifically:** muOS ships Syncthing **built in**. There is nothing
> to install on the handheld — you turn it on in a menu.

**Scope:** this guide is about **save files and savestates**, not ROMs. For ROMs, use
[Export → Sync to card](#sync-into-an-existing-card) with the card in a reader — a one-way bulk
copy is exactly the case where a card reader is least annoying. Saves are the opposite: small,
changing every session, and needed in *both* directions.

### The part that actually matters

Two RetroArch installs put saves in different places, and if they disagree, Syncthing happily
keeps two unrelated trees in sync and **nothing ever meets** — no error, just two separate save
histories you discover a month later.

muOS pins its layout in its shipped RetroArch config:

```
savefile_directory     = "/run/muos/storage/save/file"
savestate_directory    = "/run/muos/storage/save/state"
sort_savefiles_enable  = "true"      ← a subfolder per core
sort_savestates_enable = "true"
```

With that sorting on, RetroArch writes `<save directory>/<core name>/<rom name>.srm`, where the
core name is the **short** name the core reports — `mGBA`, `Snes9x`, `Genesis Plus GX` — not the
long "Nintendo - Game Boy Advance (mGBA)" label the core list shows. So the card holds:

```
MUOS/save/file/mGBA/Golden Sun.srm
MUOS/save/state/mGBA/Golden Sun.state
```

Three things have to line up, and **all three**, or the saves never meet:

| | What must match | If it doesn't |
| --- | --- | --- |
| **The folders** | Both sides sorted into per-core subfolders | Two trees, one flat and one nested — nothing matches |
| **The core name** | The subfolder is the core's short name (`mGBA`, not the long label) | Play GBA on `mGBA` here and `gpSP` there → two save sets, silently |
| **The ROM filename** | Saves are named after the content file | A differently named ROM on the handheld has a differently named save |

If you exported to the handheld with this app, the third one is already handled — the muOS export
writes exact basenames. The first two are what you're setting up below, and the app now handles
both of them for its own launches: it writes muOS's exact layout, sorting flags included.

**Saves & sync also checks all three for you.** It lists any game whose save sits under a core
folder the PC would not use — the silent one — plus saves with no game in your library, and any
conflict copies. That check is the most useful thing on the panel; it costs nothing to look.

### 1. Install Syncthing on the PC

Everything below that says *the PC's UI* can also be done in the app's **Syncthing** tab.

Download it from [syncthing.net/downloads](https://syncthing.net/downloads/). On Windows most
people use **[SyncTrayzor](https://github.com/canton7/SyncTrayzor/releases)**, which runs it in
the tray and opens the UI for you. Plain Syncthing is identical — its web UI is at
<http://127.0.0.1:8384>. Leave it running; nothing transfers otherwise.

### 2. Know where the saves are

**Until you set save syncing up, the app doesn't touch your save folders at all** — launches go
wherever your RetroArch already puts them. That matters if you've already got a sync working: the
app won't move your saves out from under it.

Once you do set it up, a managed launch is handed the save folders *and* the sorting flags for
that one run, so it writes muOS's layout:

```
<your library>\Saves\file\mGBA\Golden Sun (USA).srm
<your library>\Saves\state\mGBA\Golden Sun (USA).state
```

That's the folder you'd share below. **If Syncthing is already syncing your saves, Saves & sync
offers to use those folders instead** — the two paths above become whatever you already have, and
nothing moves. Either way nothing is written to your `retroarch.cfg`; the settings are passed per
launch, so RetroArch on its own keeps using whatever you have set there.

> **If you also start games from RetroArch itself**, those launches use *its* settings, not the
> ones above. In **RetroArch → Settings → Saving**, confirm **Sort Saves Into Folders By Core
> Name** and **Sort Save States Into Folders By Core Name** are **ON**, both *Write … to Content
> Directory* are **OFF**, and its save directories point at the two folders above. This is the
> step people skip, and it's the reason saves "don't sync" when everything else looks right.
>
> **Upgrading from an earlier version?** Saves used to live inside the app's own data folder
> (`%APPDATA%\rom-manager\retroarch-saves`). Saves & sync notices those and offers to move them,
> showing exactly what would move first. Nothing moves unless you say so, and a save already at
> the destination is left alone rather than overwritten.
>
> Games launched with a **custom emulator** command aren't covered — the app spawns those and
> doesn't know where they keep saves. Share those folders yourself if you want them synced.

### 3. Turn Syncthing on on the handheld

On muOS: **Main Menu → Configuration → Web Services → Syncthing**, toggle it **Enabled**. Connect
to WiFi (**Configuration → Connectivity**) and note the IP.

Then open `http://<device-ip>:7070` **in your PC's browser**. Configuring Syncthing from a real
keyboard beats doing it with a d-pad, and everything below assumes you're doing that.

### 4. Pair the two devices

Each side needs the other's **device ID** — a 63-character string like
`P56IOI7-MZJNU2Y-IQGDREY-DM2MGTI-MGL3BXN-PQ6W5BM-TBBZ4TJ-XZWICQ2`. The way that avoids typing it
twice:

1. In the **handheld's** UI, **Actions → Show ID**, copy it.
2. In the **PC's** UI, **Add Remote Device**, paste, name it `muOS handheld`, **Save**.
3. Within a minute the handheld shows *"New Device — <your PC> wants to connect."* Accept it
   there. No typing.

### 5. Share the saves folder

muOS keeps `file/` and `state/` under one `save/` parent, and so does this app — so this is **one
folder pair**, and one ID to retype on the handheld.

| | Folder ID | PC path | Handheld path |
| --- | --- | --- | --- |
| Saves | `rommanager-saves` | `<your library>\Saves` | `/run/muos/storage/save` |

**Two folders works just as well**, and is what you'll already have if you set this up before —
`…\saves` ⟷ `/run/muos/storage/save/file` and `…\states` ⟷ `/run/muos/storage/save/state`. The
app recognises either arrangement and will adopt yours as it stands.

In the **PC's** Syncthing UI → **Add Folder** — or press **Set up the shared folder** in Saves &
sync, which fills in exactly this:

- **Folder ID:** as above — you'll retype it on the device, so keep it short.
- **Folder Path:** as above.
- **Sharing** tab: tick the handheld.
- **File Versioning** tab: **Simple File Versioning**, keep **10** versions. ← *do not skip this*
- **Advanced** tab: untick **Watch for Changes** if the handheld's card is exFAT (see
  [troubleshooting](#saves-arent-appearing)).

Accept the folder on the handheld, and set its path to the muOS path from the table.

**Leave both sides as Send & Receive.** Unlike a ROM sync, there is no "source of truth" here —
that's the whole point. A save made on the handheld has to reach the PC and vice versa.

**Which makes versioning your safety net, not the folder type.** Set it on *both* sides. A `.srm`
is a few kilobytes; ten copies cost nothing and are the difference between "my save is corrupted"
and "let me take yesterday's."

### 6. Check that it actually joined up

After playing one game on each device, look at the two trees. You want the **same core folder
name** on both:

```
PC:        Saves\file\mGBA\Golden Sun (USA).srm
handheld:  save/file/mGBA/Golden Sun (USA).srm
```

If the core folders differ, you're running different cores for that system. Pick one and set it on
both sides — in this app it's **Settings → Launching**, on muOS it's the per-system core
assignment. **Saves & sync spots this for you** and names both folders, which is worth more than
the check itself: it's the failure that otherwise leaves no trace at all.

If one side is flat and the other is nested, step 2 didn't take.

### Savestates travel badly — save files don't

Worth knowing before you rely on it:

- A **save file** (`.srm`) is the cartridge's battery-backed memory. It's portable across cores,
  versions and architectures. Syncing it just works.
- A **savestate** is a memory dump of one specific core build. It often **won't load** in a
  different core, and can break between RetroArch versions or between a PC and an ARM handheld
  build of the same core.

Sync both if you like — many people run the same core on both and it's fine. But if a state
refuses to load on the other device, that's the reason, and the save file will still be there.

Also note muOS ships with **auto-save state on exit** and **auto-load on start** enabled, so the
handheld writes a state file every session whether you asked it to or not.

### Backing up saves without a handheld

The same folder pair works with any second machine — another PC, a NAS, a laptop. Point the PC's
folder at it with versioning on and you have a rolling backup of every save the app's managed
RetroArch has ever written, without a handheld involved at all.

---

### Troubleshooting save sync

#### Saves aren't appearing

Two usual causes.

**The layout doesn't line up.** Go back to *[Check that it actually joined up](#6-check-that-it-actually-joined-up)*.
This is by far the most common one, and it looks exactly like "syncing is broken" because
Syncthing reports both folders as fully in sync — they are; they just contain different things.

**The filesystem watcher.** muOS's documentation notes that *Watch for Changes* only works on
FAT32 — on exFAT it silently never fires, and Syncthing falls back to a periodic rescan that can
be an hour apart. Untick **Watch for Changes**, lower **Full Rescan Interval**, or click
**Rescan** on the folder after you finish playing.

And the obvious one: is the handheld awake and on WiFi? A sleeping handheld isn't an error — it'll
pull the changes when it next connects.

#### `*.sync-conflict-*` files in my saves

You played the same game in two places before the sync caught up. This is normal for saves, and
Syncthing keeps **both** rather than picking one — which is the right call, because it can't know
which is yours.

To resolve: compare the timestamps, keep the one you want, delete the other. **Don't assume the
bigger file is newer** — an `.srm` is usually a fixed size, and a later timestamp may just be
muOS's auto-save-on-exit rather than actual progress.

To avoid: let the sync finish before switching devices. Quitting the game (rather than sleeping
the handheld) flushes the save, and clicking **Rescan** pushes it immediately.

#### The savestate won't load on the other device

Different core, or a different RetroArch version. See
[Savestates travel badly](#savestates-travel-badly--save-files-dont) above. Your `.srm` save file
will still load — start the game normally rather than resuming the state.

#### My library has `*.sync-conflict-*` files in it

If your **ROM library** (not your saves) also lives inside a Syncthing folder, conflict
copies keep the original extension — `Sonic.sync-conflict-….gba`. The app **does not index
them as games**: the scan skips them, along with `.stversions/` and in-flight
`~syncthing~….tmp` files, and tells you which system they turned up in. They are reported
rather than silently dropped, because a conflict copy means two devices disagreed about a
file you own.

Nothing breaks if you leave them, but they are dead weight. Delete them once you have
picked a winner, or keep them out of the folder in the first place with these ignore
patterns (**Edit Folder → Ignore Patterns**):

```
(?d).stversions
(?d)*.sync-conflict-*
(?d)~syncthing~*.tmp
(?d).syncthing.*.tmp
```

#### Saves & sync can't find Syncthing

It looks in the usual places (`%LOCALAPPDATA%\Syncthing`, SyncTrayzor's own folder, `%APPDATA%`)
and lists every path it tried. If yours is somewhere else, or it's running on another machine,
nothing is lost: **none of this guide needs the app to talk to Syncthing at all.** The app writes
saves to a folder; Syncthing syncs that folder. The panel is a shortcut, not a dependency.

It also never installs, starts, stops or updates Syncthing — that's a background service with its
own identity and its own update cycle, and adopting it would make this app responsible for
something it can't see.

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

### 3. (Optional) Fetch the 7-Zip console — for `.7z` / `.rar`

Plain `.zip` import and export work out of the box (in-process zlib). Extracting **`.7z`
and `.rar`** archives — and unpacking the managed RetroArch `.7z` build — needs the 7-Zip
**console** binaries, which are **not committed** (redistributable, but ~2.4 MB of
version-specific binary). One command gets them:

```
npm run fetch:7zip     # → resources/7-Zip/{7z.exe, 7z.dll, 7-Zip-License.txt}
```

The version, download URL and three SHA-256 hashes are pinned in
`resources/7-Zip/7zip.lock.json`, and the script refuses to stage anything whose bytes
don't match — so the 7-Zip in a release is provably the one the lock file names.
Extraction uses Windows' own `msiexec`, not an existing 7-Zip, since bootstrapping the
pinned copy with an unpinned one would defeat the point.

All three `npm run package*` commands run this first, so a packaged build can't silently
come out with no extractor in it. At runtime the app also honours a `ROM_MANAGER_7ZIP` env
var or a `7z`/`7za` on your `PATH`. Without any of them, `.zip` still works — only
`.7z`/`.rar` are affected.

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
├── ROM-Manager-<version>-x64-setup.exe      the NSIS installer
├── ROM-Manager-<version>-x64-portable.exe   the self-contained portable build
├── latest.yml                               the update feed the installed build reads
└── ROM-Manager-<version>-x64-setup.exe.blockmap   differential-download map
```

(The version comes from `package.json`; app id `com.dinshub.rommanager`, icons from
`build/icon.ico`.) These `release/` outputs are what you'd attach to a GitHub Release.

### Automated releases (GitHub Actions)

The repo ships a workflow — [`.github/workflows/release.yml`](.github/workflows/release.yml) —
that builds the Windows installer + portable exe and publishes them to a GitHub Release.
It runs when you **push a tag** like `v1.2.3` (and can also be run manually from the
**Actions** tab, with an optional tag input; every run uploads the exes as workflow
artifacts, tag runs additionally cut a Release). The workflow fetches the pinned 7-Zip
itself, so no committed binaries are needed.

Cutting a release is just:

```bash
git tag v1.2.3
git push origin v1.2.3
```

**The Release it cuts is a draft**, and stays one until you press Publish. That is the
only rollback this project has: `allowDowngrade` is off, so once a release is public a bad
build can be superseded but never recalled. Install the actual artifact, open it, launch a
game — then publish.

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
resources/7-Zip/     bundled extractor (pinned + fetched, not committed; see above)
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

The 7-Zip console binaries aren't present. Run `npm run fetch:7zip`,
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
- **7-Zip** (used for `.7z`/`.rar` and RetroArch extraction) is bundled, at the exact
  version pinned in [`resources/7-Zip/7zip.lock.json`](resources/7-Zip/7zip.lock.json). It
  is licensed under the GNU LGPL-2.1-or-later with an unRAR-license restriction on the RAR
  code; the app only *extracts* RAR archives, never creates them. Its licence text ships
  beside the binaries, and the bundled copy is replaceable (`ROM_MANAGER_7ZIP`).

ROM Manager is licensed under the **MIT License** — see [`LICENSE`](LICENSE). What it
redistributes, what it merely downloads on your behalf, and what it never touches at all
are set out in [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
