import { describeConnection, isRemotePath, parseRemoteAddress } from './syncthing-remote';

describe('parseRemoteAddress', () => {
  it.each([
    ['192.168.1.50', 'https://192.168.1.50:8384'],
    [' raspberrypi.local ', 'https://raspberrypi.local:8384'],
    ['http://192.168.1.50:8384/', 'https://192.168.1.50:8384'],
    ['https://nas.example:443', 'https://nas.example:443'],
    ['[fe80::1]:9000', 'https://[fe80::1]:9000'],
    ['[fe80::1]', 'https://[fe80::1]:8384'],
  ])('reads %s', (typed, url) => {
    expect(parseRemoteAddress(typed)).toBe(url);
  });

  it.each(['', 'pi/admin', 'me:secret@pi', 'ftp://pi', 'my pi', 'pi:99999'])(
    'refuses "%s"',
    (typed) => {
      expect(parseRemoteAddress(typed)).toBeUndefined();
    },
  );
});

describe('describeConnection', () => {
  const remote = { id: 'X', name: 'Pi', baseUrl: 'https://pi:8384' };
  it('names the other machine, never this PC', () => {
    const { baseUrl } = remote;
    expect(describeConnection({ status: 'ready', baseUrl, version: 'v2.0.0' }, remote)).toBe(
      'Connected to Syncthing v2.0.0 on Pi.',
    );
    expect(describeConnection({ status: 'ready', baseUrl }, remote)).toBe(
      'Connected to Syncthing on Pi.',
    );
    expect(describeConnection({ status: 'unauthorised', baseUrl }, remote)).toContain(
      'Pi rejected',
    );
  });
});

it('wants a whole path on the other machine', () => {
  expect(['/srv/saves', '~/Saves', 'D:\\Saves'].every(isRemotePath)).toBe(true);
  expect(['Saves', '~', '/', './x', ''].some(isRemotePath)).toBe(false);
});
