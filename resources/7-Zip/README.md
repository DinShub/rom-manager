# Bundled 7-Zip console (ROM import — §8.5.2 / Phase 14, task 14.1)

ROM Manager spawns the 7-Zip **console** build to read and extract `.7z` and `.rar`
archives when importing games, and to unpack RetroArch's `.7z` build when launching
(§11.2, shared with this feature). Those binaries live here:

```
resources/7-Zip/
├── 7zip.lock.json        ← committed: the pinned version, URL and SHA-256 hashes
├── 7z.exe                ← fetched, not committed
├── 7z.dll                ← fetched, not committed
└── 7-Zip-License.txt     ← fetched, not committed; ships beside the binaries
```

## Getting them

```
npm run fetch:7zip     # downloads, verifies, stages; a no-op once staged
npm run check:7zip     # verifies only — exits 1 if anything is missing or wrong
```

`npm run package`, `package:portable` and `package:dir` all run `fetch:7zip` first, so a
fresh clone can no longer produce a build that silently contains **no** 7-Zip at all.

`scripts/fetch-7zip.mjs` downloads the exact MSI named in `7zip.lock.json`, refuses to go
any further unless its SHA-256 matches, extracts it with Windows' own `msiexec /a`, and
checks the two binaries against their own hashes before staging them. Extraction
deliberately does **not** use an existing 7-Zip install: bootstrapping the pinned copy
with an unpinned one would put an unverified binary straight back into the chain.

## Bumping the version

Replace all four values in `7zip.lock.json` — `version`, `released`, `url` and the three
hashes — then run `npm run fetch:7zip --force`. The diff is the review. Hashes come from
the official release at <https://github.com/ip7z/7zip/releases>.

## Why they are not committed

Redistributable, but ~2.4 MB of version-specific binary. `.gitignore` keeps this folder
out of version control except for this README and the lock file — and the lock file is
what makes the shipped build reproducible, which a committed binary would not.

## Notes

- Resolved at runtime from `resources/7-Zip/7z.exe` in development, and from the
  `extraResources` copy in a packaged build (`package.json` → `build.extraResources`).
  `electron/archive/seven-zip.ts` also honours `ROM_MANAGER_7ZIP` and a `7z`/`7za` on
  `PATH`.
- Plain `.zip` archives need **no** console — they use the in-process zlib fast path
  (`electron/archive/zip-extract.ts`). Only `.7z`/`.rar` require these files.
- RAR is read-only (extraction), which the unRAR-licensed 7-Zip codec permits. See
  [`THIRD-PARTY-NOTICES.md`](../../THIRD-PARTY-NOTICES.md).
