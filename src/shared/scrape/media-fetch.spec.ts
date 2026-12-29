import { fetchMediaBytes } from './media-fetch';
import type { BinaryFetch } from './media-fetch';

/**
 * One media download, and every way it fails (review M15). A stalled CDN used
 * to hold `scrape:apply` — or a batch's pool slot — for ever, and a body cut
 * off halfway escaped as an exception that took the game, and in a batch the
 * whole run, down with it.
 */

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 1, 2, 3, 4,
]);

const answer =
  (status: number, body: Uint8Array | (() => Promise<ArrayBuffer>)): BinaryFetch =>
  async () => ({
    status,
    arrayBuffer: typeof body === 'function' ? body : async () => body.slice().buffer,
  });

/** A server that accepts the request and then never says anything. */
const stalled: BinaryFetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });

describe('fetchMediaBytes', () => {
  it('returns the bytes of a real media file', async () => {
    const result = await fetchMediaBytes('https://x/media.png', answer(200, PNG));
    expect(result.error).toBeUndefined();
    expect(result.bytes).toEqual(PNG);
  });

  it('stops the run on a quota notice sent as a 200 page', async () => {
    const page = new TextEncoder().encode(
      '<html>Votre quota de scrape est dépassé pour aujourd’hui, revenez un autre jour</html>',
    );
    const result = await fetchMediaBytes('https://x/media.png', answer(200, page));
    expect(result.error).toMatchObject({ kind: 'quota', retryable: false });
  });

  it('does not take a page with a login link for rejected credentials', async () => {
    const page = new TextEncoder().encode('<html><a href="/login">login</a></html>');
    const result = await fetchMediaBytes('https://x/media.png', answer(200, page));
    expect(result.error).toMatchObject({ kind: 'bad-response', retryable: true });
  });

  it('turns a body cut off halfway into a retryable network error, not an exception', async () => {
    const reset = answer(200, () => Promise.reject(new Error('ECONNRESET')));
    const result = await fetchMediaBytes('https://x/media.png', reset);
    expect(result.bytes).toBeUndefined();
    expect(result.error).toMatchObject({ kind: 'network', retryable: true });
  });

  it('gives up on a stalled download after its timeout, as a retryable network error', async () => {
    const result = await fetchMediaBytes('https://x/media.png', stalled, { timeoutMs: 20 });
    expect(result.error).toMatchObject({ kind: 'network', retryable: true });
    expect(result.error?.message).toContain('too long');
  });

  it('times out a body that stalls after the headers arrived', async () => {
    const slowBody: BinaryFetch = async (_url, init) => ({
      status: 200,
      arrayBuffer: () =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    const result = await fetchMediaBytes('https://x/media.png', slowBody, { timeoutMs: 20 });
    expect(result.error).toMatchObject({ kind: 'network', retryable: true });
  });

  it('rethrows the caller’s cancellation rather than reporting it as a failure', async () => {
    const controller = new AbortController();
    const run = fetchMediaBytes('https://x/media.png', stalled, { signal: controller.signal });
    controller.abort();
    await expect(run).rejects.toThrow();
  });

  it('classifies a throttle and a quota so the queue can retry or halt on them', async () => {
    expect((await fetchMediaBytes('u', answer(429, PNG))).error).toMatchObject({
      kind: 'rate-limit',
    });
    expect((await fetchMediaBytes('u', answer(430, PNG))).error).toMatchObject({ kind: 'quota' });
  });

  it('refuses an HTML notice served as a 200', async () => {
    const html = new TextEncoder().encode('<html><body>Quota dépassé</body></html>');
    const result = await fetchMediaBytes('u', answer(200, html));
    expect(result.error).toMatchObject({ kind: 'bad-response', retryable: true });
  });
});
