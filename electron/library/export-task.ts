import type {
  ScanExportTargetRequest,
  ScanExportTargetResult,
} from '../../src/shared/ipc/contract';
import type { IpcError } from '../../src/shared/ipc/errors';
import type {
  LibraryExportPayload,
  LibraryExportResult,
  MuosExportPayloadOptions,
} from '../../src/shared/ipc/tasks';
import { exportTargetConflict, planExport } from '../../src/shared/library/export-plan';
import type {
  ExportFormat,
  ExportPlan,
  ExportScope,
  ExportTarget,
} from '../../src/shared/library/export-plan';
import { applyTargetProfile, resolveTargetProfile } from '../../src/shared/library/target-scan';
import { planMuosExport } from '../../src/shared/muos/muos-plan';
import type { MuosArtwork, MuosSdSlot } from '../../src/shared/muos/muos-plan';
import type { MuosPanel } from '../../src/shared/muos/artwork-scale';
import type { LibraryFs } from '../../src/shared/library/fs';
import type { LibraryIndex } from '../../src/shared/library/library-index';
import type { TaskContext, TaskRunner } from '../../src/shared/tasks/task-manager';
import { runExport } from './exporter';
import type { IndexStore } from './index-store';
import { scanExportTargetListing } from './target-scanner';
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

    const gamelistLocation = (await settings.read()).gamelistLocation;
    // M7: never into the library's own ROM or gamelist folders.
    const conflict = exportTargetConflict(fs, rootPath, gamelistLocation, target);
    if (conflict !== undefined) {
      throw invalid(conflict);
    }

    const index = await store.load(rootPath);
    if (index === undefined) {
      throw fail('not-found', `${rootPath} has no library index; rescan before exporting.`);
    }

    const format: ExportFormat = payload?.format === 'muos' ? 'muos' : 'es-de';
    let plan = buildExportPlan(index, format, scope, payload ?? {});
    if (plan.games === 0) {
      throw invalid('Nothing to export — the chosen scope contains no games.');
    }

    // A sync target scans the card *now* and rewrites the plan to the difference,
    // so the preview the renderer showed is never trusted for the write (§19.2).
    // `runExport` writes a sync target into its folder exactly as it does `folder`.
    if (target.kind === 'sync') {
      const listing = await scanExportTargetListing(target.path, format);
      const profile = resolveTargetProfile(format, plan, listing);
      plan = applyTargetProfile(plan, profile, { overwrite: payload?.overwrite === true }).plan;
    }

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

/**
 * Builds the export plan the task and the sync scan both run against (§9, §18).
 * The muOS options are normalised the same way whichever calls it, so the plan a
 * scan previews is identical to the one the task writes.
 */
export function buildExportPlan(
  index: LibraryIndex,
  format: ExportFormat,
  scope: ExportScope,
  options: {
    readonly includeBios?: boolean;
    readonly includeUnidentifiedBios?: boolean;
    readonly muos?: MuosExportPayloadOptions;
  },
): ExportPlan {
  const includeBios = options.includeBios === true;
  const includeUnidentifiedBios = options.includeUnidentifiedBios === true;
  return format === 'muos'
    ? planMuosExport(index, scope, {
        artwork: normaliseArtwork(options.muos?.artwork),
        descriptions: options.muos?.descriptions,
        displayNames: options.muos?.displayNames,
        favourites: options.muos?.favourites,
        customCollections: options.muos?.customCollections,
        downscaleArtwork: options.muos?.downscaleArtwork,
        artworkPanel: normalisePanel(options.muos?.artworkPanel),
        multiDiscPlaylists: options.muos?.multiDiscPlaylists,
        sdSlot: normaliseSlot(options.muos?.sdSlot),
        includeBios,
        includeUnidentifiedBios,
      })
    : planExport(index, scope, { includeBios, includeUnidentifiedBios });
}

/**
 * Scans a card and resolves the plan against it for the wizard's confirmation
 * (§19.2, §19.5). An invoke, not a task — bounded and fast, like choosing a
 * folder — returning the resolved profile and the diff. The profile is
 * overwrite-independent, so the renderer re-derives the diff for either overwrite
 * setting without re-scanning; the write itself re-scans and never trusts this.
 */
export async function scanExportTarget(
  store: IndexStore,
  request: ScanExportTargetRequest,
): Promise<ScanExportTargetResult> {
  const scope = normaliseScope(request.scope);
  if (scope === undefined) {
    throw invalid('Scanning a card needs a valid scope.');
  }
  const index = await store.load(request.rootPath);
  if (index === undefined) {
    throw fail('not-found', `${request.rootPath} has no library index; rescan first.`);
  }
  const format: ExportFormat = request.format === 'muos' ? 'muos' : 'es-de';
  const plan = buildExportPlan(index, format, scope, request);
  const listing = await scanExportTargetListing(request.path, format);
  const profile = resolveTargetProfile(format, plan, listing);
  const { diff } = applyTargetProfile(plan, profile, { overwrite: request.overwrite === true });
  return { profile, diff };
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

function normalisePanel(value: unknown): MuosPanel | undefined {
  return value === 'sd' || value === 'hd' ? value : undefined;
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
  if (raw['kind'] === 'sync') {
    return { kind: 'sync', path };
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
