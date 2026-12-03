import { copyFile, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { retryTransient } from '../src/shared/app/fs-retry';
import { noteSelfWrite } from './library/self-writes';

/**
 * Atomic file writes (§10 Safety): write a sibling temp file, then rename over
 * the target. A crash mid-write leaves the previous version intact instead of a
 * truncated one — which for the settings file and the library index is the
 * difference between "nothing happened" and "the app lost its state".
 *
 * The temp file is a sibling so the rename stays on one volume, where it is
 * atomic. On Windows `rename` maps to `MoveFileEx(MOVEFILE_REPLACE_EXISTING)`,
 * so replacing an existing file works.
 */

let counter = 0;

export async function writeFileAtomic(
  filePath: string,
  contents: string | Uint8Array,
): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });

  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}-${counter++}.tmp`,
  );

  try {
    // Written through an explicit handle so the bytes can be `fsync`ed before
    // the rename publishes them. Without that, the rename can be durable while
    // the contents are not: the filesystem is free to record "this name now
    // points at that file" before it has recorded what is *in* the file, and a
    // power loss in that window leaves settings.json existing and truncated —
    // the exact state S2's backup card had to add a recovery path for.
    const handle = await open(temporaryPath, 'w');
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Noted *before* the rename that publishes it: the watcher's event can
    // arrive while the `await` below is still settling.
    noteSelfWrite(filePath);
    // Retried briefly: on Windows a scanner or sync client holding the target
    // for an instant fails the replace with `EPERM`/`EBUSY`, and a settings
    // save or index write lost to that blip is lost for good.
    await retryTransient(() => rename(temporaryPath, filePath));
    // And the directory entry itself, so the rename survives too. Best-effort:
    // Windows does not allow opening a directory this way, and there the rename
    // is already ordered — a failure here must not fail the write.
    await syncDirectory(directory);
  } catch (cause) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}

/** `fsync` on a directory, where the platform allows it. */
async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Windows refuses to open a directory for reading; nothing to do there.
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, undefined, 2)}\n`);
}

/**
 * Moves a file, degrading to copy-verify-remove when the two paths are on
 * different volumes.
 *
 * `rename` is atomic and instant on one volume, and throws `EXDEV` across two —
 * which is not an exotic case here but the ordinary one. A library on `D:` with
 * its saves synchronised into a folder on `C:` is exactly the setup §23 exists
 * for, and a ROM folder junctioned onto another drive is how people fit a
 * library on a small SSD.
 *
 * The order is the whole point: **copy, verify, then remove the source.** The
 * copy lands through {@link copyFileAtomic}, so a torn write never appears at
 * the destination at all; the size is then checked against the source, because
 * a card that is failing can complete a short write without erroring. Only once
 * both agree is the original unlinked. Anything that goes wrong leaves the
 * source where it was and no file at the destination — the same invariant
 * `FileTransaction` builds its rollback on.
 *
 * Not verified: the bytes themselves. Reading back tens of megabytes of
 * savestates per file to compare them would cost more than it buys against
 * `copyFile` plus an atomic rename, and a short copy is what a real failure
 * looks like.
 */
export async function moveFileAcrossVolumes(fromPath: string, toPath: string): Promise<void> {
  await mkdir(path.dirname(toPath), { recursive: true });
  // Both ends: a move shows up to the watcher as a removal *and* a creation.
  noteSelfWrite(fromPath);
  noteSelfWrite(toPath);
  try {
    await rename(fromPath, toPath);
    return;
  } catch (cause) {
    if ((cause as { code?: string } | null)?.code !== 'EXDEV') {
      throw cause;
    }
  }

  const source = await stat(fromPath);
  await copyFileAtomic(fromPath, toPath);
  const copied = await stat(toPath).catch(() => undefined);
  if (copied === undefined || copied.size !== source.size) {
    await rm(toPath, { force: true }).catch(() => undefined);
    throw new Error(
      `Copying ${fromPath} across volumes produced ${copied?.size ?? 'no'} bytes of ${source.size}; ` +
        'the original was left where it is.',
    );
  }

  try {
    await rm(fromPath);
  } catch (cause) {
    // The copy is good but the original will not go. Two files is a mess; one
    // file in the wrong place with the app believing it moved is data loss.
    await rm(toPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}

/**
 * Copies `sourcePath` over `filePath` atomically — a temp sibling and a rename,
 * so an interrupted copy of a large video leaves the previous artwork rather
 * than a half-written file the resolver would serve as a broken tile (task 6.5).
 * `copyFile` streams, so nothing the size of an ISO lands in a Buffer.
 */
export async function copyFileAtomic(sourcePath: string, filePath: string): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });

  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}-${counter++}.tmp`,
  );

  try {
    await copyFile(sourcePath, temporaryPath);
    noteSelfWrite(filePath);
    await rename(temporaryPath, filePath);
  } catch (cause) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}
