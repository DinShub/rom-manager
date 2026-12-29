import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInputImports } from '@spartan-ng/helm/input';
import { HlmTextareaImports } from '@spartan-ng/helm/textarea';

import { changedFields } from '../../../../shared/sync/syncthing-overview';
import type {
  Compression,
  DeviceSettings,
  FolderSettings,
  PcSettings,
  PullOrder,
  SyncthingAction,
  VersioningKind,
} from '../../../../shared/sync/syncthing-overview';
import { SyncthingService } from '../../../core/sync/syncthing.service';

export type SettingsTarget =
  | { readonly kind: 'device'; readonly id: string; readonly settings: DeviceSettings }
  | { readonly kind: 'folder'; readonly id: string; readonly settings: FolderSettings }
  | { readonly kind: 'pc'; readonly settings: PcSettings };

/** The form's own copy: plain fields the inputs write to, addresses as one line. */
interface Draft {
  name: string;
  addresses: string;
  compression: Compression;
  introducer: boolean;
  autoAcceptFolders: boolean;
  maxSendKbps: number | null;
  maxRecvKbps: number | null;
  type: FolderSettings['type'];
  watchForChanges: boolean;
  rescanMinutes: number | null;
  versioning: VersioningKind;
  keep: number | null;
  days: number | null;
  order: PullOrder;
  ignorePermissions: boolean;
  localDiscovery: boolean;
  globalDiscovery: boolean;
  relays: boolean;
  natTraversal: boolean;
}

/**
 * Settings for one device, one folder, or this PC. Created when it opens, so it
 * starts from what Syncthing had then, and live updates behind it cannot
 * overwrite something half typed. Only the fields that changed are sent.
 */
@Component({
  selector: 'app-syncthing-settings',
  imports: [FormsModule, HlmButtonImports, HlmDialogImports, HlmInputImports, HlmTextareaImports],
  templateUrl: './syncthing-settings.html',
  styleUrl: './syncthing-tab.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SyncthingSettings implements OnInit {
  readonly syncthing = inject(SyncthingService);

  readonly target = input.required<SettingsTarget>();
  /** Whose settings these are, as it reads inside a sentence. */
  readonly place = input('this PC');
  readonly closed = output();

  readonly open = signal(true);
  draft!: Draft;
  /** `undefined` until read, `null` when Syncthing could not say. */
  readonly storedIgnores = signal<string | null | undefined>(undefined);
  ignores = '';

  readonly compressions: readonly [Compression, string][] = [
    ['metadata', 'File lists only'],
    ['always', 'Everything'],
    ['never', 'Nothing'],
  ];
  readonly orders: readonly [PullOrder, string][] = [
    ['random', 'Random'],
    ['alphabetic', 'Alphabetical'],
    ['smallestFirst', 'Smallest first'],
    ['largestFirst', 'Largest first'],
    ['oldestFirst', 'Oldest first'],
    ['newestFirst', 'Newest first'],
  ];

  ngOnInit(): void {
    const target = this.target();
    const all: Partial<DeviceSettings & FolderSettings & PcSettings> = target.settings;
    this.draft = {
      name: all.name ?? all.label ?? '',
      addresses: (all.addresses ?? all.listenAddresses ?? []).join(', '),
      compression: all.compression ?? 'metadata',
      introducer: all.introducer ?? false,
      autoAcceptFolders: all.autoAcceptFolders ?? false,
      maxSendKbps: all.maxSendKbps ?? 0,
      maxRecvKbps: all.maxRecvKbps ?? 0,
      type: all.type ?? 'sendreceive',
      watchForChanges: all.watchForChanges ?? true,
      rescanMinutes: (all.rescanSeconds ?? 0) / 60,
      versioning: all.versioning?.kind ?? 'none',
      keep: all.versioning?.keep ?? 10,
      days: all.versioning?.days ?? 0,
      order: all.order ?? 'random',
      ignorePermissions: all.ignorePermissions ?? false,
      localDiscovery: all.localDiscovery ?? true,
      globalDiscovery: all.globalDiscovery ?? true,
      relays: all.relays ?? true,
      natTraversal: all.natTraversal ?? true,
    };
    if (target.kind === 'folder') {
      void this.#loadIgnores(target.id);
    }
  }

  async #loadIgnores(folderId: string): Promise<void> {
    const text = (await this.syncthing.ignoreLines(folderId))?.join('\n') ?? null;
    this.ignores = text ?? '';
    this.storedIgnores.set(text);
  }

  title(): string {
    const target = this.target();
    switch (target.kind) {
      case 'device':
        return `${target.settings.name} settings`;
      case 'folder':
        return `${target.settings.label} settings`;
      case 'pc':
        return `Settings for ${this.place()}`;
    }
  }

  async save(): Promise<void> {
    const action = this.#action();
    if (action === undefined || (await this.syncthing.act(action))) {
      this.close();
    }
  }

  close(): void {
    this.open.set(false);
    this.closed.emit();
  }

  /** `undefined` when nothing was changed, so nothing is written. */
  #action(): SyncthingAction | undefined {
    const target = this.target();
    const draft = this.draft;
    // An emptied box keeps what was there; only a number replaces a number.
    const count = (value: number | null, before: number): number =>
      value === null || !Number.isFinite(value) ? before : Math.max(0, Math.round(value));
    const name = draft.name.trim();
    const addresses = draft.addresses
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');

    switch (target.kind) {
      case 'device': {
        const before = target.settings;
        const change = changedFields<DeviceSettings>(before, {
          name: name === '' ? before.name : name,
          addresses: addresses.length === 0 ? ['dynamic'] : addresses,
          compression: draft.compression,
          introducer: draft.introducer,
          autoAcceptFolders: draft.autoAcceptFolders,
          maxSendKbps: count(draft.maxSendKbps, before.maxSendKbps),
          maxRecvKbps: count(draft.maxRecvKbps, before.maxRecvKbps),
        });
        return isEmpty(change) ? undefined : { kind: 'edit-device', deviceId: target.id, change };
      }
      case 'folder': {
        const before = target.settings;
        const change = changedFields<FolderSettings>(before, {
          label: name === '' ? before.label : name,
          type: draft.type,
          watchForChanges: draft.watchForChanges,
          rescanSeconds: count(
            draft.rescanMinutes === null ? null : draft.rescanMinutes * 60,
            before.rescanSeconds,
          ),
          versioning: {
            kind: draft.versioning,
            keep: Math.max(1, count(draft.keep, before.versioning.keep)),
            days: count(draft.days, before.versioning.days),
          },
          order: draft.order,
          ignorePermissions: draft.ignorePermissions,
        });
        const stored = this.storedIgnores();
        const ignoresChanged = typeof stored === 'string' && this.ignores !== stored;
        return isEmpty(change) && !ignoresChanged
          ? undefined
          : {
              kind: 'edit-folder',
              folderId: target.id,
              change,
              ...(ignoresChanged
                ? { ignoreLines: this.ignores === '' ? [] : this.ignores.split(/\r?\n/) }
                : {}),
            };
      }
      case 'pc': {
        const before = target.settings;
        const change = changedFields<PcSettings>(before, {
          name: name === '' ? before.name : name,
          localDiscovery: draft.localDiscovery,
          globalDiscovery: draft.globalDiscovery,
          relays: draft.relays,
          natTraversal: draft.natTraversal,
          maxSendKbps: count(draft.maxSendKbps, before.maxSendKbps),
          maxRecvKbps: count(draft.maxRecvKbps, before.maxRecvKbps),
          listenAddresses: addresses.length === 0 ? ['default'] : addresses,
        });
        return isEmpty(change) ? undefined : { kind: 'edit-pc', change };
      }
    }
  }
}

function isEmpty(value: object): boolean {
  return Object.keys(value).length === 0;
}
