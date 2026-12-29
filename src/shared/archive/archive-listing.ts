/**
 * The peek into an archive, format-independent (§8.5.2 phase 1, task 14.1).
 *
 * Import decides what an archive contains *before* extracting a single byte:
 * a `.zip` is read straight from its central directory (`zip-crc.ts`, §7.8),
 * a `.7z`/`.rar` is listed by the bundled 7-Zip console (`7z l -slt`, parsed
 * by {@link parseSevenZipListing}). Both produce this same shape, so the pure
 * classifier in `import-plan.ts` never has to know which extractor read it.
 *
 * Node-free, so the listing model and the 7-Zip parser are unit-tested; the
 * subprocess and the file handle live in `electron/archive`.
 */

/** One member of an archive, as seen without extracting it. */
export interface ArchiveEntry {
  /** POSIX-style path inside the archive (`\` normalised to `/`). */
  readonly name: string;
  /** Uncompressed size in bytes; 0 for a directory. */
  readonly size: number;
  /** CRC-32 as eight lower-case hex chars, when the format records it. */
  readonly crc32?: string;
  readonly isDirectory: boolean;
  /** True when this member is password-protected — reported, never half-imported. */
  readonly encrypted: boolean;
  /** Present when the member is a symbolic or hard link rather than a file. */
  readonly isLink?: true;
}

export interface ArchiveListing {
  readonly entries: readonly ArchiveEntry[];
  /** True when any member is encrypted, or the archive needed a password to list. */
  readonly encrypted: boolean;
}

/**
 * Parses the technical listing 7-Zip prints for `l -slt` (task 14.1).
 *
 * The output is a header block (archive-level `Type =`, `Method =` …) followed
 * by one blank-line-separated block per member, each a set of `Key = value`
 * lines. Only `Path`, `Size`, `CRC`, `Encrypted` and the directory markers
 * (`Folder = +` / an `Attributes` containing `D`) matter here. Anything the
 * format does not record — a `.rar` without stored CRCs, a directory's empty
 * size — comes back absent rather than guessed.
 */
export function parseSevenZipListing(stdout: string): ArchiveListing {
  const lines = stdout.split(/\r?\n/);
  // Entries begin after the first separator line of dashes; everything before
  // it is the archive header, which describes the file, not its members.
  let start = lines.findIndex((line) => /^-{5,}$/.test(line.trim()));
  if (start === -1) {
    return { entries: [], encrypted: false };
  }
  start += 1;

  const entries: ArchiveEntry[] = [];
  let current: Record<string, string> = {};
  let hasFields = false;
  let anyEncrypted = false;

  const flush = (): void => {
    if (!hasFields) {
      return;
    }
    const entry = toEntry(current);
    if (entry !== undefined) {
      entries.push(entry);
      if (entry.encrypted) {
        anyEncrypted = true;
      }
    }
    current = {};
    hasFields = false;
  };

  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === '') {
      flush();
      continue;
    }
    const split = line.indexOf(' = ');
    if (split === -1) {
      continue; // a stray dashes line between blocks, or noise
    }
    current[line.slice(0, split).trim()] = line.slice(split + 3);
    hasFields = true;
  }
  flush();

  return { entries, encrypted: anyEncrypted };
}

/**
 * True when 7-Zip's stderr says the archive needs a password it was not given.
 * With the empty `-p` the args always pass (`seven-zip-args.ts`), a
 * header-encrypted `.7z` or `.rar` fails with *"Cannot open encrypted archive.
 * Wrong password?"*, and an archive whose data alone is encrypted fails
 * extraction with *"Data Error in encrypted file. Wrong password?"* — both
 * verified against the bundled 7-Zip 26.02. The console build is not localised,
 * so its English text is a stable signal.
 */
export function isSevenZipPasswordError(stderr: string): boolean {
  return /wrong password|encrypted archive|encrypted file/i.test(stderr);
}

/**
 * What one `7z l -slt -p` run means (task 14.1, review 2026-12 M24): a clean
 * exit is parsed; a password failure is the **encrypted** listing — the archive
 * is reported as locked, never half-imported — rather than an error; anything
 * else is `undefined`, for the caller to raise as a failure to read.
 */
export function interpretSevenZipList(
  code: number | null,
  stdout: string,
  stderr: string,
): ArchiveListing | undefined {
  if (code === 0) {
    return parseSevenZipListing(stdout);
  }
  if (isSevenZipPasswordError(stderr) || isSevenZipPasswordError(stdout)) {
    return { entries: [], encrypted: true };
  }
  return undefined;
}

/** 7-Zip names a link's target, and shows a Unix one's mode as `lrwxrwxrwx`. */
function isLink(fields: Record<string, string>): boolean {
  return (
    (fields['Symbolic Link'] ?? '') !== '' ||
    (fields['Hard Link'] ?? '') !== '' ||
    /(?:^|\s)l[r-][w-][xsS-]/.test(fields['Attributes'] ?? '')
  );
}

function toEntry(fields: Record<string, string>): ArchiveEntry | undefined {
  const rawPath = fields['Path'];
  if (rawPath === undefined || rawPath.trim() === '') {
    return undefined;
  }
  const name = rawPath.replace(/\\/g, '/');
  const attributes = fields['Attributes'] ?? '';
  const isDirectory =
    fields['Folder'] === '+' || /(^|\s|_)D(\s|_|$)/.test(attributes) || attributes.startsWith('D');
  const size = Number.parseInt(fields['Size'] ?? '', 10);
  const crc = fields['CRC'];

  return {
    name,
    size: Number.isFinite(size) ? size : 0,
    ...(crc !== undefined && /^[0-9a-fA-F]{1,8}$/.test(crc.trim())
      ? { crc32: crc.trim().toLowerCase().padStart(8, '0') }
      : {}),
    isDirectory,
    encrypted: (fields['Encrypted'] ?? '').trim() === '+',
    ...(isLink(fields) ? { isLink: true as const } : {}),
  };
}
