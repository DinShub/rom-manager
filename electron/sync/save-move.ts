import { copyFile, link, lstat, mkdir, rename, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import { noteSelfWrite } from '../library/self-writes';

/**
 * Moving one save into the shared folder **without ever replacing a file that
 * is already there** (Q31's rule; review H8).
 *
 * The migration used to rest that promise on its preview: files the plan saw at
 * the destination were skipped, and the rest were `rename`d — which on Windows
 * replaces whatever is at the destination. The preview looked one level deep
 * while the legacy listing went three, and in any case it was a snapshot: a save
 * Syncthing pulled from the handheld after it was taken was overwritten by an
 * older one from `userData`, which is the one irreversible guess §23.5 refuses
 * to make. So the move itself refuses now, and the caller reports a refusal as
 * a skip.
 *
 * - **One volume** (the common case): a hard link to the new name, then the old
 *   name is removed. Creating a link fails with `EEXIST` if anything holds the
 *   name — atomically, with no gap for a pull to land in.
 * - **Across volumes, or a filesystem without hard links** (an exFAT card): a
 *   verified copy into a temp sibling, published by a link where the
 *   destination allows one and otherwise by a rename straight after checking
 *   the name is free — the narrowest window such a volume offers. Only once the
 *   copy is published is the original removed.
 *
 * Anything that goes wrong leaves the original where it was.
 */
export type SaveMoveOutcome = 'moved' | 'exists';

/** Link failures that mean "no hard link possible here", not "something is wrong". */
const LINK_UNSUPPORTED = new Set([
  'EXDEV',
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EISDIR',
  'EMLINK',
  'ENOSYS',
  'EINVAL',
]);

let counter = 0;

export async function moveSaveWithoutOverwrite(
  fromPath: string,
  toPath: string,
): Promise<SaveMoveOutcome> {
  await mkdir(path.dirname(toPath), { recursive: true });
  // Both ends: a move shows up to the library watcher as a removal and a creation.
  noteSelfWrite(fromPath);
  noteSelfWrite(toPath);

  try {
    await link(fromPath, toPath);
  } catch (cause) {
    const code = codeOf(cause);
    if (code === 'EEXIST') {
      return 'exists';
    }
    if (code === undefined || !LINK_UNSUPPORTED.has(code)) {
      throw cause;
    }
    return copyWithoutOverwrite(fromPath, toPath);
  }

  try {
    await unlink(fromPath);
  } catch (cause) {
    // One file under two names is a mess; the app believing it moved while the
    // old name is still there is worse. The new name is ours — made a moment
    // ago, where nothing was — so it is the one that goes.
    await unlink(toPath).catch(() => undefined);
    throw cause;
  }
  return 'moved';
}

async function copyWithoutOverwrite(fromPath: string, toPath: string): Promise<SaveMoveOutcome> {
  if (await exists(toPath)) {
    return 'exists';
  }
  const source = await stat(fromPath);
  const temporary = path.join(
    path.dirname(toPath),
    // The name Syncthing gives its own part-copied files, so it neither sends this
    // one to the other devices nor holds it open.
    `.syncthing.${path.basename(toPath)}.${process.pid}-${counter++}.tmp`,
  );
  try {
    await copyFile(fromPath, temporary);
    const copied = await stat(temporary);
    if (copied.size !== source.size) {
      throw new Error(
        `Copying ${fromPath} produced ${copied.size} bytes of ${source.size}; the original was left where it is.`,
      );
    }
    if ((await publish(temporary, toPath)) === 'exists') {
      return 'exists';
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }

  try {
    await rm(fromPath);
  } catch (cause) {
    // The copy is good but the original will not go: undo the copy, so the save
    // is in exactly one place and the caller reports it as not moved.
    await rm(toPath, { force: true }).catch(() => undefined);
    throw cause;
  }
  return 'moved';
}

/** Gives `temporary` the name `toPath` only if nothing holds that name. */
async function publish(temporary: string, toPath: string): Promise<'published' | 'exists'> {
  try {
    await link(temporary, toPath);
    return 'published';
  } catch (cause) {
    const code = codeOf(cause);
    if (code === 'EEXIST') {
      return 'exists';
    }
    if (code === undefined || !LINK_UNSUPPORTED.has(code)) {
      throw cause;
    }
  }
  if (await exists(toPath)) {
    return 'exists';
  }
  await rename(temporary, toPath);
  return 'published';
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (cause) {
    if (codeOf(cause) === 'ENOENT') {
      return false;
    }
    throw cause;
  }
}

function codeOf(cause: unknown): string | undefined {
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
