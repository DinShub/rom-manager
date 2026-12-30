import {
  SYNCTHING_ENDPOINTS,
  addDeviceRequest,
  configRequest,
  connectionsRequest,
  createFolderRequest,
  dbCompletionRequest,
  dbNeedRequest,
  dbStatusRequest,
  deviceIdRequest,
  deviceStatsRequest,
  discoveryRequest,
  dismissDeviceRequest,
  dismissFolderRequest,
  eventsRequest,
  folderErrorsRequest,
  healthRequest,
  liveShareEntries,
  ignoresRequest,
  isAllowedRequest,
  newFolderRequest,
  parseConnections,
  parseEvents,
  parseFolderCompletion,
  parseFolderStatus,
  parseIgnores,
  parseNeededFiles,
  parsePendingDevices,
  parseSystemStatus,
  patchDeviceRequest,
  patchFolderRequest,
  patchOptionsRequest,
  pendingDevicesRequest,
  pendingFoldersRequest,
  removeDeviceRequest,
  removeFolderRequest,
  restartRequiredRequest,
  savesFolderBody,
  scanRequest,
  setIgnoresRequest,
  shareFolderRequest,
  statusRequest,
  versionRequest,
} from './syncthing-api';

describe("Syncthing's REST API (§23.10, task 27.4)", () => {
  it('builds nothing outside the endpoint table', () => {
    // The table's most important content is what is absent: no PUT /rest/config,
    // no db/override, no restart (§23.1, §23.10).
    const every = [
      healthRequest(),
      versionRequest(),
      statusRequest(),
      configRequest(),
      connectionsRequest(),
      dbStatusRequest('f'),
      dbCompletionRequest('f', 'd'),
      dbNeedRequest('f'),
      scanRequest('f'),
      eventsRequest(0),
      createFolderRequest({ id: 'f', label: 'l', path: 'p' }),
      shareFolderRequest('f', ['d']),
      ignoresRequest('f'),
      setIgnoresRequest('f', ['x']),
      deviceIdRequest('d'),
      addDeviceRequest('d', 'n'),
      pendingDevicesRequest(),
      restartRequiredRequest(),
      newFolderRequest({
        id: 'f',
        label: 'l',
        path: 'p',
        type: 'sendreceive',
        keepOldCopies: true,
        deviceIds: ['d'],
      }),
      patchDeviceRequest('d', { paused: true }),
      removeDeviceRequest('d'),
      patchFolderRequest('f', { paused: true }),
      patchOptionsRequest({ relaysEnabled: false }),
      removeFolderRequest('f'),
      pendingFoldersRequest(),
      dismissDeviceRequest('d'),
      dismissFolderRequest('f', 'd'),
      folderErrorsRequest('f'),
      deviceStatsRequest(),
      discoveryRequest(),
    ];
    for (const request of every) {
      expect(isAllowedRequest(request)).toBe(true);
    }
  });

  it('refuses the endpoints that would lose data', () => {
    expect(isAllowedRequest({ method: 'POST', path: '/rest/db/override', needsKey: true })).toBe(
      false,
    );
    expect(isAllowedRequest({ method: 'POST', path: '/rest/config', needsKey: true })).toBe(false);
    expect(isAllowedRequest({ method: 'POST', path: '/rest/system/restart', needsKey: true })).toBe(
      false,
    );
    // `PUT` is not even a method `SyncthingMethod` can express, so the table could
    // not list one — the compiler rejects the assertion. What it must also never
    // list is the paths.
    const paths: readonly string[] = SYNCTHING_ENDPOINTS.map((endpoint) => endpoint.path);
    expect(paths).not.toContain('/rest/db/override');
    expect(paths).not.toContain('/rest/system/restart');
    expect(paths).not.toContain('/rest/system/shutdown');
  });

  it('will not build a removal that names nothing', () => {
    // `DELETE /rest/config/folders/` addresses the collection, not an item.
    expect(() => removeFolderRequest(' ')).toThrow();
    expect(() => removeDeviceRequest('')).toThrow();
  });

  it('asks health without a key, so the two questions stay separate', () => {
    expect(healthRequest().needsKey).toBe(false);
    expect(statusRequest().needsKey).toBe(true);
  });

  describe('the folder body (§23.4) — every setting inverted from §19', () => {
    const body = savesFolderBody({
      id: 'rommanager-saves',
      label: 'ROM Manager saves',
      path: 'D:\\Emulators Stuff\\Saves',
      deviceIds: ['AAA', 'BBB'],
    });

    it('is sendreceive on both sides, because there is no source of truth', () => {
      expect(body['type']).toBe('sendreceive');
    });

    it('turns versioning on, which replaces sendonly as the safety mechanism', () => {
      expect(body['versioning']).toEqual({
        type: 'simple',
        params: { keep: '10' },
        cleanupIntervalS: 3600,
      });
    });

    it('turns the watcher off, because muOS documents it as FAT32-only', () => {
      expect(body['fsWatcherEnabled']).toBe(false);
    });

    it('shares with the devices given, in the API spelling', () => {
      expect(body['devices']).toEqual([{ deviceID: 'AAA' }, { deviceID: 'BBB' }]);
    });

    it('patches only the share list when sharing an adopted folder', () => {
      const request = shareFolderRequest('someone-elses', ['AAA']);
      expect(request.method).toBe('PATCH');
      expect(request.path).toBe('/rest/config/folders/someone-elses');
      expect(request.body).toEqual({ devices: [{ deviceID: 'AAA' }] });
    });

    it('sends the folder’s existing entries back whole, encryption password and all', () => {
      // A PATCH replaces the `devices` array. An entry cut down to its id would
      // drop an untrusted device's password and start sending it plaintext.
      const live = {
        folders: [
          {
            id: 'ra-saves',
            devices: [
              { deviceID: 'THIS-PC', introducedBy: '', encryptionPassword: '' },
              { deviceID: 'CLOUD-BOX', introducedBy: '', encryptionPassword: 'hunter2' },
            ],
          },
        ],
      };
      const current = liveShareEntries(live, 'ra-saves');
      const request = shareFolderRequest('ra-saves', ['THIS-PC', 'cloud-box', 'HANDHELD'], current);
      expect(request.body).toEqual({
        devices: [
          { deviceID: 'THIS-PC', introducedBy: '', encryptionPassword: '' },
          { deviceID: 'CLOUD-BOX', introducedBy: '', encryptionPassword: 'hunter2' },
          { deviceID: 'HANDHELD' },
        ],
      });
      // A folder the answer does not have is "could not read", not "no devices".
      expect(liveShareEntries(live, 'missing')).toBeUndefined();
      expect(liveShareEntries(null, 'ra-saves')).toBeUndefined();
    });
  });

  it('escapes a folder id in a path rather than pasting it in', () => {
    expect(shareFolderRequest('a b/c', []).path).toBe('/rest/config/folders/a%20b%2Fc');
  });

  it('puts the folder in the query for everything that takes one', () => {
    expect(dbStatusRequest('saves').query).toEqual({ folder: 'saves' });
    expect(scanRequest('saves').query).toEqual({ folder: 'saves' });
    expect(scanRequest('saves', 'file/mGBA').query).toEqual({ folder: 'saves', sub: 'file/mGBA' });
  });

  it('long-polls events with a since and a timeout', () => {
    const request = eventsRequest(41, 60);
    expect(request.query?.['since']).toBe('41');
    expect(request.query?.['timeout']).toBe('60');
    expect(request.query?.['events']).toContain('FolderSummary');
    // Never a negative or fractional since — it goes into a URL.
    expect(eventsRequest(-5).query?.['since']).toBe('0');
  });
});

describe('parsing what Syncthing answers', () => {
  it('reads myID, which every manual fallback needs', () => {
    expect(parseSystemStatus({ myID: 'AAA-BBB', uptime: 120 })).toEqual({
      myID: 'AAA-BBB',
      uptimeSeconds: 120,
    });
  });

  it('reads a folder status, defaulting every number rather than throwing', () => {
    expect(parseFolderStatus({ state: 'idle', needBytes: 0 })).toEqual({
      state: 'idle',
      needBytes: 0,
      needFiles: 0,
      globalBytes: 0,
      localBytes: 0,
      pullErrors: 0,
    });
    expect(parseFolderStatus(null).needBytes).toBe(0);
  });

  it('reads remoteState, which is how acceptance is confirmed rather than assumed', () => {
    expect(parseFolderCompletion({ completion: 100, remoteState: 'valid' })).toMatchObject({
      completion: 100,
      remoteState: 'valid',
    });
  });

  it('reads the needed file names from all three buckets', () => {
    expect(
      parseNeededFiles({
        progress: [{ name: 'file/mGBA/A.srm' }],
        queued: [{ name: 'file/mGBA/B.srm' }],
        rest: [{ name: 'state/mGBA/C.state' }, { nope: 1 }],
      }),
    ).toEqual(['file/mGBA/A.srm', 'file/mGBA/B.srm', 'state/mGBA/C.state']);
    expect(parseNeededFiles('nonsense')).toEqual([]);
  });

  it('reads events, dropping entries with no id or type', () => {
    const events = parseEvents([
      { id: 4, type: 'FolderSummary', data: { folder: 'saves' }, time: '2026-07-31T10:00:00Z' },
      { type: 'NoId', data: {} },
      { id: 5, type: 'DeviceConnected', data: { device: 'AAA' } },
    ]);
    expect(events.map((event) => event.id)).toEqual([4, 5]);
    expect(events[0]?.folder).toBe('saves');
    expect(events[1]?.device).toBe('AAA');
    expect(parseEvents(null)).toEqual([]);
  });

  it('reads which peers are connected right now', () => {
    expect(
      parseConnections({ connections: { AAA: { connected: true }, BBB: { connected: false } } }),
    ).toEqual({ AAA: true, BBB: false });
  });

  it('reads stored ignore patterns and pending devices', () => {
    expect(parseIgnores({ ignore: ['(?d).stversions', 42] })).toEqual(['(?d).stversions']);
    expect(parsePendingDevices({ AAA: { name: 'muOS' }, BBB: {} })).toEqual([
      { id: 'AAA', name: 'muOS' },
      { id: 'BBB' },
    ]);
  });
});
