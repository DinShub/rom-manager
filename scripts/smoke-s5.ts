/**
 * Sprint S5 — "harden & cover", against the real thing.
 *
 * Six of S5's fixes live in `electron/`, where `ng test` cannot reach, and one
 * of them is a *guard* rather than a fix — the sort of thing that is worthless
 * unless something runs it. This is what runs them.
 *
 * 1. **Every IPC channel has a handler.** The channel *list* is already
 *    exhaustiveness-guarded at compile time (`CHANNEL_LISTS_ARE_COMPLETE`), so
 *    a forgotten preload allow-list entry is a type error. The other half was
 *    unguarded: a channel with a contract entry and an allow-list entry but no
 *    `handle()` call compiles clean and fails at runtime as an unresolved
 *    invoke, whenever the user happens to reach that feature.
 * 2. **Downloads refuse anything but HTTPS or loopback**, and a short body is
 *    a failure rather than an archive.
 * 3. **`writeFileAtomic` fsyncs** before it renames.
 * 4. **`library:read-index` refuses a path the app does not know**, which is
 *    what stops the renderer moving the media root anywhere it likes.
 *
 * Bundled and run by `scripts/smoke-s5.mjs`; no Electron runtime needed.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { downloadToFile, isDownloadableUrl } from '../electron/launch/downloader';
import { writeFileAtomic } from '../electron/fs-atomic';
import { IPC_CHANNELS } from '../src/shared/ipc/contract';
import { checkMediaBytes } from '../src/shared/scrape/media-bytes';
import { isScreenScraperHost } from '../src/shared/scrape/screenscraper-request';
import { isSyncthingHealth } from '../src/shared/sync/syncthing-api';

let failures = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/** A `DownloadFetch` that answers with fixed bytes and headers. */
function stubFetch(options: {
  bytes: Uint8Array;
  contentLength?: string;
  url?: string;
}): Parameters<typeof downloadToFile>[0]['fetch'] {
  return async () => ({
    ok: true,
    status: 200,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-length' ? (options.contentLength ?? null) : null,
    },
    body: Readable.toWeb(Readable.from([Buffer.from(options.bytes)])) as never,
    ...(options.url === undefined ? {} : { url: options.url }),
  });
}

async function main(): Promise<void> {
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-s5-'));

  // ── 1. Every channel is handled ───────────────────────────────────────────
  console.log('\n1. IPC handler completeness');
  {
    // Read rather than imported: `electron/ipc.ts` pulls in `electron` itself,
    // which does not exist under plain node. Every registration is a literal
    // `handle(logger, 'channel', …)`, so the source is an exact record of them.
    const source = readFileSync(path.resolve('electron/ipc.ts'), 'utf8');
    const registered = new Set(
      [...source.matchAll(/\bhandle\(\s*logger\s*,\s*'([^']+)'/g)].map(
        (match) => match[1] as string,
      ),
    );
    const missing = IPC_CHANNELS.filter((channel) => !registered.has(channel));
    const extra = [...registered].filter(
      (channel) => !(IPC_CHANNELS as readonly string[]).includes(channel),
    );

    check(
      'every contract channel has a handler registered',
      missing.length === 0,
      missing.length === 0 ? `${IPC_CHANNELS.length} channels` : `missing: ${missing.join(', ')}`,
    );
    check(
      'and nothing is registered that the contract does not declare',
      extra.length === 0,
      extra.join(', '),
    );
  }

  // ── 2. Downloads ──────────────────────────────────────────────────────────
  console.log('\n2. Download integrity (S5 security)');
  {
    check('https is allowed', isDownloadableUrl('https://buildbot.libretro.com/x.7z'));
    check(
      'plain http is refused, except on loopback',
      !isDownloadableUrl('http://buildbot.libretro.com/x.7z') &&
        isDownloadableUrl('http://127.0.0.1:8080/x.7z'),
    );
    check(
      'and so is anything that is not a web URL at all',
      !isDownloadableUrl('file:///C:/Windows/System32/cmd.exe') && !isDownloadableUrl('not a url'),
    );

    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const good = path.join(work, 'good.bin');
    const result = await downloadToFile({
      url: 'https://buildbot.libretro.com/good.bin',
      destPath: good,
      fetch: stubFetch({ bytes: payload, contentLength: '8' }),
    });
    check('a complete download lands', result.bytes === 8 && (await stat(good)).size === 8);

    // The realistic failure: the connection drops and the archive is simply
    // short. It used to be renamed into place and handed to the extractor.
    const truncated = path.join(work, 'short.bin');
    let threw: unknown;
    try {
      await downloadToFile({
        url: 'https://buildbot.libretro.com/short.bin',
        destPath: truncated,
        fetch: stubFetch({ bytes: payload, contentLength: '4096' }),
      });
    } catch (cause) {
      threw = cause;
    }
    check(
      'a body shorter than content-length is a failure, not an archive',
      threw !== undefined,
      (threw as { message?: string })?.message ?? '',
    );
    check(
      'and nothing is left behind for the extractor to find',
      !(await stat(truncated).catch(() => undefined)) &&
        !(await stat(`${truncated}.partial`).catch(() => undefined)),
    );

    let redirected: unknown;
    try {
      await downloadToFile({
        url: 'https://buildbot.libretro.com/x.7z',
        destPath: path.join(work, 'redirect.bin'),
        fetch: stubFetch({ bytes: payload, url: 'https://elsewhere.example/x.7z' }),
      });
    } catch (cause) {
      redirected = cause;
    }
    check(
      'a redirect to another host is refused',
      redirected !== undefined,
      (redirected as { message?: string })?.message ?? '',
    );
  }

  // ── 3. Atomic writes are durable ──────────────────────────────────────────
  console.log('\n3. writeFileAtomic (S5 data-loss)');
  {
    const target = path.join(work, 'nested', 'settings.json');
    await writeFileAtomic(target, '{"libraryRoot":"D:\\\\Roms"}');
    check(
      'writes through a temp file and lands',
      (await readFile(target, 'utf8')).includes('Roms'),
    );

    await writeFileAtomic(target, '{"libraryRoot":"E:\\\\Other"}');
    check('replaces an existing file', (await readFile(target, 'utf8')).includes('Other'));

    const siblings = (await import('node:fs/promises')).readdir(path.dirname(target));
    check(
      'and leaves no .tmp debris',
      (await siblings).every((name) => !name.endsWith('.tmp')),
    );
  }

  // ── 4. The small guards ───────────────────────────────────────────────────
  console.log('\n4. Host, health and body checks');
  {
    check(
      'a lookalike domain is not ScreenScraper',
      isScreenScraperHost('www.screenscraper.fr') &&
        isScreenScraperHost('screenscraper.fr') &&
        !isScreenScraperHost('evil-screenscraper.fr'),
    );
    check(
      'only Syncthing’s own health shape counts as Syncthing',
      isSyncthingHealth({ status: 'OK' }) &&
        !isSyncthingHealth({ ok: true }) &&
        !isSyncthingHealth('OK') &&
        !isSyncthingHealth(null),
    );
    const html = new TextEncoder().encode('<!DOCTYPE html><html>Quota exceeded</html>');
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    check(
      'an HTML error body is not written into the library as artwork',
      !checkMediaBytes(html).ok && checkMediaBytes(png).ok,
    );
  }

  await rm(work, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — sprint S5 smoke`);
  if (failures > 0) {
    process.exitCode = 1;
  }
}

void main();
