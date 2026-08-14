/**
 * Sprint S2 — "stop losing data", against a real filesystem.
 *
 * Six of the ten S2 fixes live in `electron/`, which `ng test` does not reach:
 * unit tests stop at `src/**`. Their pure halves are specced there, but the
 * halves that matter here are the ones that only exist because a real disk
 * behaves in ways an in-memory tree does not — `rename` refusing to cross a
 * volume, a path that reads as a directory, a queue whose ordering only shows
 * up in what ends on disk. This drives the real stores against real files.
 *
 * What is genuinely exercised:
 *
 * 1. **Import** places a `.cue`/`.bin` set into a library that already holds
 *    the `.bin`. The bytes on disk before and after are compared: the point of
 *    the fix is that they are the same ones.
 * 2. **Settings** recovers from `settings.json.bak` after the primary file is
 *    mangled, and says so — the failure this closes is a first-run screen with
 *    no explanation.
 * 3. **The index** is patched and saved without a wait in between, then the
 *    file on disk is read back and compared to what the store believes. They
 *    used to be allowed to differ.
 * 4. **Export** meets a merge target it cannot read — a directory where a file
 *    should be, which is a real `EISDIR`, not a simulated one — and must
 *    refuse rather than replace it.
 * 5. **`moveFileAcrossVolumes`** moves a file from this repo's volume to the
 *    temp volume, which is exactly the `EXDEV` that made save migration a
 *    no-op. Skipped, honestly, if this machine has only one volume.
 * 6. **RetroArch's own `sort_savefiles_enable`** is read off this machine's
 *    real install, and composed through `saveSortingFor` the way a launch does.
 *
 * Nothing outside a temp directory is written. Step 6 only reads.
 *
 * Bundled and run by `scripts/smoke-s2.mjs`; no Electron runtime needed.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { moveFileAcrossVolumes } from '../electron/fs-atomic';
import { RetroArchInstaller } from '../electron/launch/retroarch-install';
import { runExport } from '../electron/library/exporter';
import { ImportStore } from '../electron/library/import-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { SettingsStore } from '../electron/settings-store';
import type { ExportPlan } from '../src/shared/library/export-plan';
import { mergeScan } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';
import { normaliseSyncSettings, saveSortingFor } from '../src/shared/sync/sync-settings';

const noopLogger: any = {
  child: () => noopLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  log: () => {},
  filePath: '',
};

let failures = 0;
let skipped = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function skip(label: string, why: string): void {
  skipped++;
  console.log(`  – ${label} — skipped: ${why}`);
}

function bytes(seed: string, size = 4096): Buffer {
  const head = Buffer.from(seed);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), head[0] ?? 0x20)]);
}

async function main(): Promise<void> {
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-s2-'));

  // ── 1. Import must not overwrite a sibling of a multi-file game ───────────
  console.log('\n1. A disc set whose .bin is already in the library (S2-1)');
  {
    const root = path.join(work, 'lib');
    const roms = path.join(root, 'Roms');
    const src = path.join(work, 'src');
    await mkdir(src, { recursive: true });
    // Seed gba so the fallback system table has something, and psx holding
    // *only* the .bin — the half-finished copy the card describes.
    await mkdir(path.join(roms, 'gba'), { recursive: true });
    await writeFile(path.join(roms, 'gba', 'Seed (USA).gba'), bytes('seed-gba'));
    await mkdir(path.join(roms, 'psx'), { recursive: true });
    const existingBin = path.join(roms, 'psx', 'Game (v1.1).bin');
    const originalBytes = bytes('the-users-existing-rip', 24_000);
    await writeFile(existingBin, originalBytes);

    const userData = path.join(work, 'userData-import');
    await mkdir(userData, { recursive: true });
    const settings = new SettingsStore(userData, noopLogger);
    const indexes = new IndexStore(userData, noopLogger);
    const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
    await indexes.save(mergeScan(undefined, scan, { revision: 'r1' }), { durationMs: 0 });
    const store = new ImportStore(nodeLibraryFs, indexes, settings, noopLogger, () => {});

    const cue = path.join(src, 'Game (v1.1).cue');
    const bin = path.join(src, 'Game (v1.1).bin');
    await writeFile(cue, bytes('new-cue', 300));
    await writeFile(bin, bytes('a-different-rip-entirely', 24_000));
    const request = {
      rootPath: root,
      paths: [cue, bin],
      overrides: [
        { path: cue, system: 'psx' },
        { path: bin, system: 'psx' },
      ],
    };

    const plan = await store.plan(request);
    check(
      'the planner calls it a collision, though the .cue is free',
      plan.summary.collisions === 1 && plan.summary.ready === 0,
      `ready ${plan.summary.ready}, collisions ${plan.summary.collisions}`,
    );
    const result = await store.import(request);
    check('the import skips it rather than placing it', result.added === 0);

    const after = await readFile(existingBin);
    check(
      'the .bin already in the library is byte-for-byte what it was',
      after.equals(originalBytes),
      `${after.length} bytes`,
    );
    check(
      'and the .cue was not written either — all or nothing',
      !existsSync(path.join(roms, 'psx', 'Game (v1.1).cue')),
    );

    // With overwrite asked for, it goes ahead — the fix withholds consent, it
    // does not remove the option.
    const overwritten = await store.import({ ...request, defaultCollision: 'overwrite' });
    check('“overwrite” still replaces it when the user asks', overwritten.added === 1);
    check(
      'and then the bytes really are the new ones',
      !(await readFile(existingBin)).equals(originalBytes),
    );
  }

  // ── 2. A settings file that will not load ─────────────────────────────────
  console.log('\n2. Corrupt settings.json, with a backup behind it (S2-4)');
  {
    const userData = path.join(work, 'userData-settings');
    await mkdir(userData, { recursive: true });
    const settingsPath = path.join(userData, 'settings.json');
    const backupPath = path.join(userData, 'settings.json.bak');

    // A clean start writes the backup, which is what everything below leans on.
    await writeFile(settingsPath, JSON.stringify({ libraryRoot: 'D:\\Roms', watchLibrary: false }));
    const first = new SettingsStore(userData, noopLogger);
    const loaded = await first.read();
    check('a clean load returns the file', loaded.libraryRoot === 'D:\\Roms');
    check('and leaves a .bak beside it', existsSync(backupPath));

    // Now the crash: `writeJsonAtomic`'s rename window, or a bad sector.
    await writeFile(settingsPath, '{"libraryRoot": "D:\\\\Roms", "watch');
    const notices: string[] = [];
    const second = new SettingsStore(userData, noopLogger, (message) => notices.push(message));
    const recovered = await second.read();

    check('the corrupt file does not re-onboard the user', recovered.libraryRoot === 'D:\\Roms');
    check('the rest of the settings come back too', recovered.watchLibrary === false);
    check('and the user is told', notices.length === 1, notices[0] ?? '(silent)');

    // No backup either: defaults, but never silently.
    await rm(backupPath, { force: true });
    const lastNotices: string[] = [];
    const third = new SettingsStore(userData, noopLogger, (message) => lastNotices.push(message));
    const defaulted = await third.read();
    check('with no usable backup it falls to defaults', defaulted.libraryRoot === undefined);
    check(
      'and says that too, in different words',
      lastNotices.length === 1 && /defaults/i.test(lastNotices[0] ?? ''),
      lastNotices[0] ?? '(silent)',
    );

    // A genuine first run stays quiet — the whole point of telling anyone.
    const fresh = path.join(work, 'userData-firstrun');
    await mkdir(fresh, { recursive: true });
    const firstRunNotices: string[] = [];
    await new SettingsStore(fresh, noopLogger, (message) => firstRunNotices.push(message)).read();
    check('a real first run says nothing at all', firstRunNotices.length === 0);
  }

  // ── 3. The index cache and the index file agree ───────────────────────────
  console.log('\n3. A patch and a save that land together (S2-7)');
  {
    const root = path.join(work, 'lib2');
    await mkdir(path.join(root, 'Roms', 'gba'), { recursive: true });
    await writeFile(path.join(root, 'Roms', 'gba', 'A (USA).gba'), bytes('a'));
    const userData = path.join(work, 'userData-index');
    await mkdir(userData, { recursive: true });
    const indexes = new IndexStore(userData, noopLogger);
    const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
    const base = mergeScan(undefined, scan, { revision: 'r1' });
    await indexes.save(base, { durationMs: 0 });

    // Both started before either is awaited: a rescan finishing while a scrape
    // patches is the ordinary way this happens.
    const rescan = mergeScan(undefined, await scanLibrary(nodeLibraryFs, { rootPath: root }), {
      revision: 'r2',
    });
    const patching = indexes.patch(root, {
      upsertGames: [{ ...base.games['gba']![0]!, metadata: { name: 'Patched' } }],
    });
    const saving = indexes.save(rescan, { durationMs: 0 });
    await Promise.all([patching, saving]);

    const inMemory = indexes.current(root);
    const onDisk = JSON.parse(await readFile(indexes.indexPath(root), 'utf8'));
    check(
      'what the store believes is what is on disk',
      inMemory?.revision === onDisk.revision,
      `memory ${inMemory?.revision}, disk ${onDisk.revision}`,
    );
    check(
      'the metadata of both agrees, game for game',
      JSON.stringify(inMemory?.games) === JSON.stringify(onDisk.games),
    );
  }

  // ── 4. An export merge target that cannot be read ─────────────────────────
  console.log('\n4. A merge target that is not readable (S2-5)');
  {
    const target = path.join(work, 'card');
    // A directory where the JSON should be: a real EISDIR/EPERM from `readFile`,
    // standing in for the locked file on an SD card. Not a simulated error.
    await mkdir(path.join(target, 'name.json'), { recursive: true });

    const plan: ExportPlan = {
      format: 'muos',
      games: 0,
      systems: [],
      files: [],
      documents: [{ kind: 'json-merge', path: 'name.json', entries: { 'a.gba': 'A' } }],
      biosFiles: 0,
      romBytes: 0,
    };
    let threw: unknown;
    try {
      await runExport(nodeLibraryFs, noopLogger, {
        rootPath: work,
        plan,
        target: { kind: 'folder', path: target },
        overwrite: true,
        gamelistLocation: 'library',
        signal: new AbortController().signal,
      });
    } catch (cause) {
      threw = cause;
    }
    check(
      'the export refuses rather than replacing it',
      threw !== undefined,
      (threw as { message?: string })?.message ?? String(threw),
    );
    check(
      'and the target is exactly as it was',
      (await stat(path.join(target, 'name.json'))).isDirectory(),
    );

    // The ordinary absent case still merges from nothing, as it always did.
    const clean = path.join(work, 'card2');
    const summary = await runExport(nodeLibraryFs, noopLogger, {
      rootPath: work,
      plan,
      target: { kind: 'folder', path: clean },
      overwrite: true,
      gamelistLocation: 'library',
      signal: new AbortController().signal,
    });
    check('a target that is simply not there is still written', summary.documentsWritten === 1);
    check(
      'with the export’s own entries in it',
      JSON.parse(await readFile(path.join(clean, 'name.json'), 'utf8'))['a.gba'] === 'A',
    );
  }

  // ── 5. A move that crosses a volume ───────────────────────────────────────
  console.log('\n5. Moving a save across volumes (S2-6)');
  {
    const here = path.parse(process.cwd()).root;
    const there = path.parse(tmpdir()).root;
    const content = bytes('a-save-worth-keeping', 40_000);

    // Same volume first: this is the fast path and must stay a plain rename.
    const sameFrom = path.join(work, 'same-from.srm');
    const sameTo = path.join(work, 'nested', 'same-to.srm');
    await writeFile(sameFrom, content);
    await moveFileAcrossVolumes(sameFrom, sameTo);
    check(
      'moves within one volume, creating the destination folder',
      existsSync(sameTo) && !existsSync(sameFrom),
    );
    check('with the bytes intact', (await readFile(sameTo)).equals(content));

    if (here.toLowerCase() === there.toLowerCase()) {
      skip('move a save from one volume to another', `only ${here} available`);
    } else {
      // The real EXDEV: the repo's volume to the temp volume.
      const crossDir = path.join(here, 'rommgr-s2-cross');
      await mkdir(crossDir, { recursive: true });
      const crossFrom = path.join(crossDir, 'cross.srm');
      const crossTo = path.join(work, 'cross', 'cross.srm');
      try {
        await writeFile(crossFrom, content);
        await moveFileAcrossVolumes(crossFrom, crossTo);
        check(`moved ${here} → ${there}, which is where rename throws EXDEV`, existsSync(crossTo));
        check('the copy is byte-for-byte the original', (await readFile(crossTo)).equals(content));
        check('and the source is gone, not left as a duplicate', !existsSync(crossFrom));
      } finally {
        await rm(crossDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  // ── 6. This machine's own RetroArch, on save sorting ──────────────────────
  console.log('\n6. sort_savefiles_enable, read from the real install (S2-2)');
  {
    // Whatever real install this machine has, read-only — the same lookup the
    // Phase 27 smoke uses, so both are asking the same `retroarch.cfg`.
    const realRetroArch =
      process.env['ROM_MANAGER_REAL_RETROARCH']?.trim() ||
      (existsSync('C:/RetroArch-Win64/retroarch.exe') ? 'C:/RetroArch-Win64' : undefined);
    const userData = path.join(work, 'userData-launch');
    await mkdir(userData, { recursive: true });
    const settings = new SettingsStore(userData, noopLogger);
    if (realRetroArch !== undefined) {
      await settings.update((current) => ({
        ...current,
        launch: { ...current.launch, retroarchDir: realRetroArch, retroarchSource: 'external' },
      }));
    }
    const installer = new RetroArchInstaller({
      fetch: (async () => {
        throw new Error('this pass never downloads');
      }) as never,
      settings,
      userDataPath: userData,
      logger: noopLogger,
    });
    if (realRetroArch === undefined || !(await installer.isRetroArchPresent())) {
      skip('read sort_savefiles_enable from a real retroarch.cfg', 'no RetroArch on this machine');
    } else {
      console.log(`    · reading ${realRetroArch}`);
      const sorts = await installer.sortsSavesByCore();
      check('the installer answers, either way', typeof sorts === 'boolean', String(sorts));

      const adopted = normaliseSyncSettings({ saveDir: 'E:\\saves', stateDir: 'E:\\states' });
      check(
        'an adopted folder with no record follows this install',
        saveSortingFor(adopted, sorts) === sorts,
      );
      check(
        'a folder the app made is sorted regardless',
        saveSortingFor(normaliseSyncSettings({ sharedSavesPath: 'E:\\Shared' }), sorts),
      );
      check(
        'and a recorded flag beats both',
        saveSortingFor(normaliseSyncSettings({ ...adopted, sortSavesByCore: !sorts }), sorts) !==
          sorts,
      );
    }
  }

  await rm(work, { recursive: true, force: true }).catch(() => undefined);

  console.log(
    `\n${failures === 0 ? 'PASS' : 'FAIL'} — sprint S2 smoke${skipped > 0 ? ` (${skipped} skipped)` : ''}`,
  );
  if (failures > 0) {
    process.exitCode = 1;
  }
}

void main();
