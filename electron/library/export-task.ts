import type { IpcError } from '../../src/shared/ipc/errors';
import type { LibraryExportPayload, LibraryExportResult } from '../../src/shared/ipc/tasks';
import { planExport } from '../../src/shared/library/export-plan';
import type {
  ExportPlan,
  ExportScope,
  ExportTarget,
} from '../../src/shared/library/export-plan';
import { planMuosExport } from '../../src/shared/muos/muos-plan';
import type { MuosArtwork, MuosSdSlot } from '../../src/shared/muos/muos-plan';
import type { LibraryFs } from '../../src/shared/library/fs';
import type { TaskContext, TaskRunner } from '../../src/shared/tasks/task-manager';
import { runExport } from './exporter';
import type { IndexStore } from './index-store';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings-store';

/**
 * The `library:export` task (§9, tasks 9.1–9.7).
 *
 * Like the scan task, this is the one place the work runs: it validates the
 * request, plans the export against the persisted index (the same pure plan the
 * renderer previewed), reads the gamelist location from settings, and hands the
 * plan to the export engine — streaming its progress and staying cancellable
 * throughout. The engine only ever writes under the chosen target, so a cancelled
 * or failed export leaves the source library untouched.
 */
export function createExportRunner(
  fs: LibraryFs,
  logger: Logger,
  store: IndexStore,
  settings: SettingsStore,
): TaskRunner {
  const exportLog = logger.child('export');

  return async (context: TaskContext): Promise<LibraryExportResult> => {
    const payload = context.payload as Partial<LibraryExportPayload> | undefined;
    const rootPath = payload?.rootPath;
    if (typeof rootPath !== 'string' || rootPath.trim() === '') {
      throw invalid('library:export needs the library root path.');
    }
    const scope = normaliseScope(payload?.scope);
    if (scope === undefined) {
      throw invalid('library:export needs a valid scope.');
    }
    const target = normaliseTarget(payload?.target);
    if (target === undefined) {
      throw invalid('library:export needs a folder or zip destination.');
    }

    const index = await store.load(rootPath);
    if (index === undefined) {
      throw fail('not-found', `${rootPath} has no library index; rescan before exporting.`);
    }

    const plan: ExportPlan =
      payload?.format === 'muos'
        ? planMuosExport(index, scope, {
            artwork: normaliseArtwork(payload?.muos?.artwork),
            descriptions: payload?.muos?.descriptions,
            displayNames: payload?.muos?.displayNames,
            favourites: payload?.muos?.favourites,
            sdSlot: normaliseSlot(payload?.muos?.sdSlot),
            includeBios: payload?.includeBios === true,
            includeUnidentifiedBios: payload?.includeUnidentifiedBios === true,
          })
        : planExport(index, scope, {
            includeBios: payload?.includeBios === true,
            includeUnidentifiedBios: payload?.includeUnidentifiedBios === true,
          });
    if (plan.games === 0) {
      throw invalid('Nothing to export — the chosen scope contains no games.');
    }

    const gamelistLocation = (await settings.read()).gamelistLocation;
    const summary = await runExport(fs, exportLog, {
      rootPath,
      plan,
      target,
      overwrite: payload?.overwrite === true,
      gamelistLocation,
      signal: context.signal,
      onProgress: (progress) => context.report(progress),
    });

    return {
      target: summary.target,
      format: plan.format,
      games: plan.games,
      filesWritten: summary.filesWritten,
      filesSkipped: summary.filesSkipped,
      documentsWritten: summary.documentsWritten,
      bytesWritten: summary.bytesWritten,
    };
  };
}

const ARTWORK_VALUES: readonly MuosArtwork[] = ['box', 'preview', 'splash', 'grid', 'video'];

/** Filters a crossed-IPC artwork list to the known sets, or `undefined` for the default. */
function normaliseArtwork(value: unknown): readonly MuosArtwork[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const sets = value.filter((item): item is MuosArtwork =>
    ARTWORK_VALUES.includes(item as MuosArtwork),
  );
  return sets;
}

function normaliseSlot(value: unknown): MuosSdSlot | undefined {
  return value === 'sd1' || value === 'sd2' ? value : undefined;
}

/** Coerces the crossed-IPC scope into one the planner accepts, or `undefined`. */
function normaliseScope(value: unknown): ExportScope | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  if (raw['kind'] === 'library') {
    return { kind: 'library' };
  }
  if (raw['kind'] === 'systems') {
    const systems = toStringArray(raw['systems']);
    return systems.length === 0 ? undefined : { kind: 'systems', systems };
  }
  if (raw['kind'] === 'games') {
    const games = Array.isArray(raw['games'])
      ? raw['games'].filter(isGameRef).map((ref) => ({
          system: ref.system,
          basename: ref.basename,
          romPath: ref.romPath,
        }))
      : [];
    return games.length === 0 ? undefined : { kind: 'games', games };
  }
  return undefined;
}

function normaliseTarget(value: unknown): ExportTarget | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const path = typeof raw['path'] === 'string' ? raw['path'].trim() : '';
  if (path === '') {
    return undefined;
  }
  if (raw['kind'] === 'zip') {
    return { kind: 'zip', path };
  }
  return raw['kind'] === 'folder' ? { kind: 'folder', path } : undefined;
}

function isGameRef(value: unknown): value is { system: string; basename: string; romPath: string } {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Record<string, unknown>)['system'] === 'string' &&
    typeof (value as Record<string, unknown>)['basename'] === 'string' &&
    typeof (value as Record<string, unknown>)['romPath'] === 'string'
  );
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
}

function invalid(message: string): IpcError {
  return { code: 'invalid-request', message };
}

function fail(code: IpcError['code'], message: string): IpcError {
  return { code, message };
}
