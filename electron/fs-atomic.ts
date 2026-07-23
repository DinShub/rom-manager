import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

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
    await writeFile(temporaryPath, contents, 'utf8');
    await rename(temporaryPath, filePath);
  } catch (cause) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, undefined, 2)}\n`);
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
    await rename(temporaryPath, filePath);
  } catch (cause) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}
