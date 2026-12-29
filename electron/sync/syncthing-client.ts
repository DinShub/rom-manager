import { X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { checkServerIdentity, rootCertificates } from 'node:tls';

import { isAllowedRequest } from '../../src/shared/sync/syncthing-api';
import type { SyncthingRequest } from '../../src/shared/sync/syncthing-api';
import type { Logger } from '../logger';

/**
 * The one place this app speaks to Syncthing over HTTP (§23.10, task 27.4).
 *
 * Thin: it turns a pure {@link SyncthingRequest} into a `fetch`, adds the
 * `X-API-Key` header, and hands the body back. Every decision about *what* to
 * ask lives in `syncthing-api.ts`, and this file refuses to send anything that
 * module did not sanction — `isAllowedRequest` is checked at the door, so the
 * refusals in §23.10 (no `PUT /rest/config`, no `db/override`, no restart) are
 * enforced by code rather than by everyone remembering.
 *
 * Auth is the one header, which also sidesteps the GUI's CSRF machinery. Two
 * behaviours are worth knowing before they are discovered the hard way:
 * `/rest/noauth/health` needs no key at all, so *"is it running"* and *"is my key
 * right"* are separate questions with separate answers; and Syncthing checks
 * that the `Host` header **looks like localhost when the GUI is bound to
 * localhost**, so a remote localhost-bound instance is that instance's
 * configuration to change — reported, never worked around with
 * `insecureSkipHostcheck`.
 */

/** The `fetch`-shaped transport — Electron `net.fetch` or the global one. */
export type HttpFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

/** Every way a call can fail, as something the UI can act on. */
export type SyncthingFailure =
  | { readonly kind: 'unreachable'; readonly message: string }
  | { readonly kind: 'unauthorised'; readonly message: string }
  | { readonly kind: 'not-found'; readonly message: string }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'http'; readonly status: number; readonly message: string };

export type SyncthingOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SyncthingFailure };

export interface SyncthingClientOptions {
  readonly fetch: HttpFetch;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly logger?: Logger;
  /** Short by default: this is a local daemon, and the UI waits on it. */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 6_000;

export class SyncthingClient {
  readonly #fetch: HttpFetch;
  readonly #baseUrl: string;
  readonly #apiKey: string | undefined;
  readonly #logger: Logger | undefined;
  readonly #timeoutMs: number;

  constructor(options: SyncthingClientOptions) {
    this.#fetch = options.fetch;
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#apiKey = options.apiKey;
    this.#logger = options.logger?.child('syncthing');
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  /**
   * Sends one sanctioned request and parses the JSON body.
   *
   * A single retry, and only on `unreachable`: a local daemon that is mid-restart
   * refuses one connection and answers the next, while a 401 or a 404 will say
   * the same thing however many times it is asked.
   */
  async send<T = unknown>(
    request: SyncthingRequest,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<SyncthingOutcome<T>> {
    if (!isAllowedRequest(request)) {
      // Not a runtime check for the user's benefit — a guard against this file
      // growing an endpoint §23.10 refused.
      return {
        ok: false,
        error: {
          kind: 'refused',
          message: `${request.method} ${request.path} is not an endpoint this app uses.`,
        },
      };
    }
    if (request.needsKey && (this.#apiKey === undefined || this.#apiKey === '')) {
      return {
        ok: false,
        error: { kind: 'unauthorised', message: 'No Syncthing API key was found to use.' },
      };
    }

    const first = await this.#attempt<T>(request, options);
    if (first.ok || first.error.kind !== 'unreachable') {
      return first;
    }
    // A cancellation arrives as `unreachable` — the fetch threw, and from here
    // that is indistinguishable from the daemon being down. Retrying it meant
    // "stop" started a second request instead of stopping the first, and that
    // second one could not be cancelled at all: `addEventListener('abort')` on
    // a signal that has *already* aborted never fires, so nothing but the
    // timeout would have ended it.
    if (options.signal?.aborted === true) {
      return first;
    }
    return this.#attempt<T>(request, options);
  }

  async #attempt<T>(
    request: SyncthingRequest,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<SyncthingOutcome<T>> {
    const url = this.urlFor(request);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? this.#timeoutMs);
    const onAbort = (): void => controller.abort();
    // Belt and braces for the same hazard as above: a signal already aborted
    // when the attempt begins fires no `abort` event, so it has to be read
    // rather than waited for.
    if (options.signal?.aborted === true) {
      controller.abort();
    }
    options.signal?.addEventListener('abort', onAbort);

    try {
      const response = await this.#fetch(url, {
        method: request.method,
        headers: {
          ...(request.needsKey && this.#apiKey !== undefined ? { 'X-API-Key': this.#apiKey } : {}),
          ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          error: {
            kind: 'unauthorised',
            message: 'Syncthing rejected the API key.',
          },
        };
      }
      if (response.status === 404) {
        return {
          ok: false,
          error: { kind: 'not-found', message: `Syncthing has no ${request.path}.` },
        };
      }
      const text = await response.text();
      if (!response.ok) {
        // Syncthing answers a bad request with a plain-text reason, which is
        // more useful than the status alone — a duplicate folder id says so.
        return {
          ok: false,
          error: {
            kind: 'http',
            status: response.status,
            message: text.trim() === '' ? `Syncthing answered ${response.status}.` : text.trim(),
          },
        };
      }
      return { ok: true, value: (text.trim() === '' ? undefined : safeJson(text)) as T };
    } catch (cause) {
      const message = describeFailure(cause);
      this.#logger?.debug('Syncthing request failed', { path: request.path, message });
      return {
        ok: false,
        error: { kind: 'unreachable', message },
      };
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** The absolute URL for a request — exported behaviour, so a test can read it. */
  urlFor(request: SyncthingRequest): string {
    const query = new URLSearchParams(request.query ?? {}).toString();
    return `${this.#baseUrl}${request.path}${query === '' ? '' : `?${query}`}`;
  }
}

/** A JSON body, or `undefined` when the daemon answered something else. */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A failure's message with its nested causes' codes. `fetch` rejects with a
 * bare "fetch failed" and keeps the reason — a refused connection, a refused
 * certificate — on `cause`, and those two need different answers (review M19).
 */
function describeFailure(cause: unknown): string {
  const parts: string[] = [];
  let current: unknown = cause;
  for (let depth = 0; depth < 3 && current !== undefined && current !== null; depth++) {
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }
    const code = (current as { code?: unknown }).code;
    parts.push(typeof code === 'string' ? `${current.message} (${code})` : current.message);
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(': ');
}

/**
 * A transport that trusts the one certificate Syncthing generated for its own
 * GUI (review M19).
 *
 * With "Use HTTPS for GUI" on, Syncthing serves a self-signed certificate from
 * `https-cert.pem` in its home — the folder the API key is read from — and the
 * app's usual transport, which trusts only the system's roots, refused it: a
 * running daemon was reported "not running". This verifies the chain against
 * that certificate (and the usual roots, for a GUI someone gave a real
 * certificate) and accepts the server's identity only when it presents exactly
 * that certificate. The hostname check is what it replaces, not verification:
 * Syncthing names the certificate after the machine, and the app dials the
 * loopback address, so the names never agree.
 *
 * Only ever used for the daemon whose home the certificate came from; see
 * `guiTransportFor`.
 */
export function pinnedHttpsFetch(certificatePem: string): HttpFetch {
  const pinned = new X509Certificate(certificatePem).fingerprint256;
  const ca = [...rootCertificates, certificatePem];
  return (url, init = {}) =>
    new Promise((resolve, reject) => {
      const outgoing = httpsRequest(
        url,
        {
          method: init.method ?? 'GET',
          ...(init.headers === undefined ? {} : { headers: init.headers }),
          ...(init.signal === undefined ? {} : { signal: init.signal }),
          ca,
          checkServerIdentity: (host, certificate) =>
            certificate.fingerprint256 === pinned
              ? undefined
              : checkServerIdentity(host, certificate),
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () => {
            const status = response.statusCode ?? 0;
            const body = Buffer.concat(chunks).toString('utf8');
            resolve({ status, ok: status >= 200 && status < 300, text: async () => body });
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(init.body);
    });
}
