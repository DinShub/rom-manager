# Bundled 7-Zip console (ROM import — §8.5.2 / Phase 14, task 14.1)

Place the 7-Zip **console** binaries here so ROM Manager can read and extract
`.7z` and `.rar` archives when importing games, and unpack RetroArch's `.7z`
build when launching (§11.2, shared with this feature):

```
resources/7-Zip/
├── 7z.exe
└── 7z.dll
```

- Get them from the official 7-Zip "extra" package (<https://www.7-zip.org/>),
  the standalone console `7za.exe`, or your system's 7-Zip install.
- They are resolved automatically at runtime:
  - in development from `resources/7-Zip/7z.exe` (this folder), and
  - in a packaged build from `resources/7-Zip/7z.exe`, shipped via
    electron-builder `extraResources` (see `package.json` → `build.extraResources`).
  - `electron/archive/seven-zip.ts` also honours `ROM_MANAGER_7ZIP` and a `7z`/`7za`
    on `PATH`.

**Not committed to the repo.** The binaries are redistributable but large and
version-specific; keep them out of version control (this folder is `.gitignore`d
except for this README) and add them per build machine.

Plain `.zip` archives need **no** console — they use the in-process zlib fast
path (`electron/archive/zip-extract.ts`). Only `.7z`/`.rar` require these files.
RAR is read-only (extraction), which the unRAR-licensed 7-Zip codec permits.
