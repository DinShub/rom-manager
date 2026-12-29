import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInputImports } from '@spartan-ng/helm/input';

import { fileNameOf } from '../../../../shared/library/paths';
import type { NewFolderType } from '../../../../shared/sync/syncthing-api';
import {
  describeDevice,
  describeFolder,
  describeFolderType,
  deviceIdProblem,
  shortId,
} from '../../../../shared/sync/syncthing-overview';
import type {
  PendingDevice,
  PendingFolder,
  SyncthingDeviceView,
  SyncthingFolderView,
} from '../../../../shared/sync/syncthing-overview';
import { describeConnection } from '../../../../shared/sync/syncthing-remote';
import { formatFileSize } from '../../../core/library/game-details';
import { SyncthingService } from '../../../core/sync/syncthing.service';
import { ConfirmService } from '../../../core/ui/confirm.service';
import { NotificationService } from '../../../core/ui/notification.service';
import { SyncthingSettings } from './syncthing-settings';
import type { SettingsTarget } from './syncthing-settings';

/**
 * The Syncthing tab: status, devices and folders, so none of the everyday jobs
 * need Syncthing's own page. Rare settings stay there, one link away.
 *
 * It exists only while it is on screen, and live updates run for exactly as long.
 */
@Component({
  selector: 'app-syncthing-tab',
  imports: [
    FormsModule,
    HlmBadgeImports,
    HlmButtonImports,
    HlmDialogImports,
    HlmInputImports,
    NgIcon,
    SyncthingSettings,
  ],
  templateUrl: './syncthing-tab.html',
  styleUrl: './syncthing-tab.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SyncthingTab {
  readonly syncthing = inject(SyncthingService);
  readonly #confirm = inject(ConfirmService);
  readonly #notify = inject(NotificationService);

  readonly overview = this.syncthing.overview;
  readonly ready = computed(() => this.syncthing.presence()?.status === 'ready');
  readonly presenceLine = computed(() => {
    const presence = this.syncthing.presence();
    return presence === undefined
      ? 'Looking for Syncthing…'
      : describeConnection(presence, this.overview()?.remote);
  });
  readonly remote = computed(() =>
    this.syncthing.remotes().find((entry) => entry.id === this.syncthing.target()),
  );
  /** The machine on screen, as it reads inside a sentence. */
  readonly place = computed(() => this.remote()?.name ?? 'this PC');
  readonly myId = computed(() => {
    const presence = this.syncthing.presence();
    return presence?.status === 'ready' ? presence.myId : undefined;
  });

  /** The one open card, as `device:<id>` or `folder:<id>`. */
  readonly expanded = signal<string | undefined>(undefined);
  /** What the settings dialog is editing, while it is open. */
  readonly settingsFor = signal<SettingsTarget | undefined>(undefined);

  readonly deviceDialog = signal(false);
  readonly newDeviceId = signal('');
  readonly newDeviceName = signal('');
  readonly newDeviceFolders = signal<readonly string[]>([]);
  /** Said once something is typed, not at an empty field. */
  readonly newDeviceProblem = computed(() => {
    const overview = this.overview();
    const id = this.newDeviceId().trim();
    return id === '' || overview === undefined ? undefined : deviceIdProblem(id, overview);
  });
  readonly canAddDevice = computed(
    () => this.newDeviceId().trim() !== '' && this.newDeviceProblem() === undefined,
  );

  readonly remoteDialog = signal(false);
  readonly remoteAddress = signal('');
  readonly remoteKey = signal('');
  readonly remoteProblem = signal<string | undefined>(undefined);

  readonly folderDialog = signal(false);
  /** Set while accepting an offer, whose id and sender are not up for editing. */
  readonly offer = signal<PendingFolder | undefined>(undefined);
  readonly newFolderPath = signal('');
  readonly newFolderLabel = signal('');
  readonly newFolderType = signal<NewFolderType>('sendreceive');
  readonly newFolderKeep = signal(true);
  readonly newFolderDevices = signal<readonly string[]>([]);

  readonly describeDevice = describeDevice;
  readonly describeFolder = describeFolder;
  readonly describeFolderType = describeFolderType;
  readonly formatFileSize = formatFileSize;
  readonly shortId = shortId;

  constructor() {
    void this.syncthing.start();
    inject(DestroyRef).onDestroy(() => void this.syncthing.stop());
  }

  toggle(key: string): void {
    this.expanded.update((current) => (current === key ? undefined : key));
  }

  editPc(): void {
    const settings = this.overview()?.pc;
    if (settings !== undefined) {
      this.settingsFor.set({ kind: 'pc', settings });
    }
  }

  async copyMyId(): Promise<void> {
    const id = this.myId();
    if (id !== undefined) {
      await navigator.clipboard.writeText(id);
      this.#notify.success('Device ID copied');
    }
  }

  openWebUi(): void {
    const presence = this.syncthing.presence();
    if (presence?.status === 'ready') {
      window.open(presence.baseUrl, '_blank', 'noopener');
    }
  }

  openDownloads(): void {
    window.open('https://syncthing.net/downloads/', '_blank', 'noopener');
  }

  /* Other machines */

  async switchTo(target?: string): Promise<void> {
    this.expanded.set(undefined);
    await this.syncthing.switchTo(target);
  }

  showAddRemote(): void {
    this.remoteAddress.set('');
    this.remoteKey.set('');
    this.remoteProblem.set(undefined);
    this.remoteDialog.set(true);
  }

  async addRemote(): Promise<void> {
    this.remoteProblem.set(undefined);
    const problem = await this.syncthing.addRemote(this.remoteAddress(), this.remoteKey());
    this.remoteProblem.set(problem);
    if (problem === undefined) {
      this.expanded.set(undefined);
      this.remoteDialog.set(false);
      this.remoteKey.set('');
    }
  }

  async forgetRemote(id: string, name: string): Promise<void> {
    const confirmed = await this.#confirm.confirm({
      header: `Disconnect ${name}?`,
      message:
        'Rom Manager forgets its address and key. Syncthing keeps running there, and nothing stops syncing.',
      acceptLabel: 'Disconnect',
    });
    if (confirmed) {
      await this.syncthing.forgetRemote(id);
    }
  }

  /* Devices */

  showAddDevice(pending?: PendingDevice): void {
    this.newDeviceId.set(pending?.id ?? '');
    this.newDeviceName.set(pending?.name ?? '');
    this.newDeviceFolders.set([]);
    this.deviceDialog.set(true);
  }

  async addDevice(): Promise<void> {
    const added = await this.syncthing.act({
      kind: 'add-device',
      deviceId: this.newDeviceId().trim(),
      name: this.newDeviceName().trim(),
      folderIds: this.newDeviceFolders(),
    });
    // A device that was added but not fully shared is in the list now, where the
    // rest can be finished, so only a device still missing keeps the dialog open.
    if (added || this.newDeviceProblem() !== undefined) {
      this.deviceDialog.set(false);
    }
  }

  async removeDevice(device: SyncthingDeviceView): Promise<void> {
    const confirmed = await this.#confirm.confirm({
      header: `Remove ${device.name}?`,
      message:
        `${this.remote()?.name ?? 'This PC'} stops syncing every folder with it. ` +
        'Files stay where they are on both devices.',
      acceptLabel: 'Remove',
      danger: true,
    });
    if (confirmed) {
      await this.syncthing.act({ kind: 'remove-device', deviceId: device.id });
    }
  }

  /* Folders */

  showAddFolder(): void {
    this.offer.set(undefined);
    this.newFolderPath.set('');
    this.newFolderLabel.set('');
    this.newFolderType.set('sendreceive');
    this.newFolderKeep.set(true);
    this.newFolderDevices.set([]);
    this.folderDialog.set(true);
  }

  acceptFolder(offer: PendingFolder): void {
    if (offer.alreadyHere) {
      void this.syncthing.act({
        kind: 'share-folder',
        folderId: offer.id,
        deviceId: offer.deviceId,
        shared: true,
      });
      return;
    }
    this.showAddFolder();
    this.offer.set(offer);
    this.newFolderLabel.set(offer.label);
    this.newFolderType.set(offer.encryption === 'receive' ? 'receiveencrypted' : 'sendreceive');
    this.newFolderDevices.set([offer.deviceId]);
  }

  async chooseFolder(): Promise<void> {
    const path = await this.syncthing.chooseFolder();
    if (path !== undefined) {
      this.newFolderPath.set(path);
      if (this.newFolderLabel().trim() === '') {
        this.newFolderLabel.set(fileNameOf(path));
      }
    }
  }

  async addFolder(): Promise<void> {
    const offer = this.offer();
    const added = await this.syncthing.act({
      kind: 'add-folder',
      ...(offer === undefined ? {} : { folderId: offer.id }),
      label: this.newFolderLabel().trim(),
      path: this.newFolderPath().trim(),
      type: this.newFolderType(),
      keepOldCopies: this.newFolderKeep(),
      deviceIds: this.newFolderDevices(),
    });
    if (added) {
      this.folderDialog.set(false);
    }
  }

  async removeFolder(folder: SyncthingFolderView): Promise<void> {
    const confirmed = await this.#confirm.confirm({
      header: `Stop syncing ${folder.label}?`,
      message:
        `Syncthing forgets this folder on ${this.place()}. The files in ${folder.path} are not deleted.` +
        (folder.carriesSaves ? ' Your game saves sync through it, so they will stop syncing.' : ''),
      acceptLabel: 'Stop syncing',
      danger: true,
    });
    if (confirmed) {
      await this.syncthing.act({ kind: 'remove-folder', folderId: folder.id });
    }
  }

  share(folderId: string, deviceId: string, shared: boolean): void {
    void this.syncthing.act({ kind: 'share-folder', folderId, deviceId, shared });
  }

  sharedWith(folder: SyncthingFolderView): string {
    return this.syncthing
      .devices()
      .filter((device) => folder.deviceIds.includes(device.id))
      .map((device) => device.name)
      .join(', ');
  }

  /** `list` with `id` added or taken out — the dialogs' checkbox lists. */
  toggled(list: readonly string[], id: string): readonly string[] {
    return list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id];
  }
}
