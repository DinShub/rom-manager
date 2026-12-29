import { TestBed } from '@angular/core/testing';

import { emptyOverview } from '../../../shared/sync/syncthing-overview';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { NotificationService } from '../ui/notification.service';
import { SyncthingService } from './syncthing.service';

const overview = emptyOverview({ status: 'ready', baseUrl: 'http://127.0.0.1:8384' });

function setup(invoke: (channel: string) => Promise<unknown>) {
  const said: string[] = [];
  TestBed.configureTestingModule({
    providers: [
      { provide: IpcService, useValue: { available: () => true, listen: () => {}, invoke } },
      { provide: AppErrorService, useValue: { report: () => said.push('error') } },
      {
        provide: NotificationService,
        useValue: {
          success: (text: string) => said.push(`ok: ${text}`),
          failure: (_: string, detail: string) => said.push(`refused: ${detail}`),
        },
      },
    ],
  });
  return { service: TestBed.inject(SyncthingService), said };
}

describe('SyncthingService', () => {
  const action = { kind: 'rescan-folder', folderId: 'f' } as const;

  it('reports a refusal as a refusal, and still takes the fresh overview', async () => {
    const { service, said } = setup(async () => ({
      ok: false,
      message: 'no such folder',
      overview,
    }));
    expect(await service.act(action)).toBe(false);
    expect(said).toEqual(['refused: no such folder']);
    expect(service.overview()).toBe(overview);
    expect(service.busy()).toBe(false);
  });

  it('does not stay busy after a call that failed outright', async () => {
    const { service, said } = setup(() => Promise.reject(new Error('gone')));
    expect(await service.act(action)).toBe(false);
    expect(said).toEqual(['error']);
    expect(service.busy()).toBe(false);
  });
});
