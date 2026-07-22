/**
 * The single error shape that crosses the IPC boundary.
 *
 * Electron serialises thrown errors into an opaque string, so main-process
 * handlers never reject: they return a failure envelope carrying this object.
 */

export const IPC_ERROR_CODES = [
  'unknown',
  'invalid-request',
  'not-found',
  'io',
  'cancelled',
  'unsupported',
  'unavailable',
] as const;

export type IpcErrorCode = (typeof IPC_ERROR_CODES)[number];

export interface IpcError {
  readonly code: IpcErrorCode;
  readonly message: string;
  /** Developer-facing detail (stack, syscall). Never shown verbatim in the UI. */
  readonly details?: string;
}

/** Successful invoke result. */
export interface IpcOk<T> {
  readonly ok: true;
  readonly value: T;
}

/** Failed invoke result. */
export interface IpcFail {
  readonly ok: false;
  readonly error: IpcError;
}

export type IpcResult<T> = IpcOk<T> | IpcFail;

export function ipcOk<T>(value: T): IpcOk<T> {
  return { ok: true, value };
}

export function ipcFail(error: IpcError): IpcFail {
  return { ok: false, error };
}

export function isIpcError(value: unknown): value is IpcError {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<IpcError>;
  return (
    typeof candidate.message === 'string' &&
    typeof candidate.code === 'string' &&
    (IPC_ERROR_CODES as readonly string[]).includes(candidate.code)
  );
}

/** Normalises anything thrown into the wire error shape. */
export function toIpcError(cause: unknown, fallbackCode: IpcErrorCode = 'unknown'): IpcError {
  if (isIpcError(cause)) {
    return cause;
  }
  if (cause instanceof Error) {
    const code = cause.name === 'AbortError' ? 'cancelled' : (nodeErrnoCode(cause) ?? fallbackCode);
    return { code, message: cause.message || cause.name, details: cause.stack };
  }
  if (typeof cause === 'string' && cause.length > 0) {
    return { code: fallbackCode, message: cause };
  }
  return { code: fallbackCode, message: 'An unexpected error occurred.' };
}

function nodeErrnoCode(error: Error): IpcErrorCode | undefined {
  const errno = (error as Error & { code?: unknown }).code;
  if (typeof errno !== 'string') {
    return undefined;
  }
  if (errno === 'ENOENT') {
    return 'not-found';
  }
  return 'io';
}

/** An `IpcError` thrown on the renderer side by the IPC client. */
export class IpcCallError extends Error {
  readonly code: IpcErrorCode;
  readonly details?: string;
  readonly channel: string;

  constructor(channel: string, error: IpcError) {
    super(error.message);
    this.name = 'IpcCallError';
    this.channel = channel;
    this.code = error.code;
    this.details = error.details;
  }

  toIpcError(): IpcError {
    return { code: this.code, message: this.message, details: this.details };
  }
}
