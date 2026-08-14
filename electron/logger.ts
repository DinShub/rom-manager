import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

import { isLevelEnabled } from '../src/shared/logging/log-level';
import type { LogLevel } from '../src/shared/logging/log-level';
import { redact, redactString } from '../src/shared/logging/redact';

/**
 * Structured main-process logging: levelled, JSON-lines on disk, secrets
 * redacted on every path (§10 "Secrets").
 */

const MAX_LOG_BYTES = 2 * 1024 * 1024;

/**
 * How long a line may sit in memory before it reaches the disk.
 *
 * Short enough that a log tailed during a scan still looks live, long enough
 * that a burst of a few hundred lines becomes one write instead of a few
 * hundred. Errors ignore it entirely — see {@link LogSink.write}.
 */
const FLUSH_INTERVAL_MS = 250;

/** A hard ceiling on buffered bytes, so a flood flushes on volume, not only time. */
const MAX_BUFFERED_BYTES = 64 * 1024;

export interface LoggerOptions {
  readonly logFilePath: string;
  readonly level: LogLevel;
  readonly mirrorToConsole: boolean;
}

export interface LogRecord {
  readonly time: string;
  readonly level: LogLevel;
  readonly scope: string;
  readonly message: string;
  readonly context?: unknown;
}

/**
 * The one thing that actually touches the log file, shared by every `Logger`
 * and every child scope writing to it.
 *
 * It used to be three synchronous syscalls **per line** — `mkdirSync` for a
 * directory that exists after the first one, `statSync` to re-measure a file
 * whose size it had just changed itself, and `appendFileSync` — all on the main
 * process, during exactly the scans and batch scrapes that produce the most
 * lines. The directory is now made once, the size is tracked in memory, and
 * lines are batched: a burst becomes one write of a few kilobytes rather than
 * hundreds of round trips.
 *
 * **Why `appendFileSync` and not a `WriteStream`.** A stream would take the
 * write off the main thread entirely, which is better on paper. It also has to
 * be closed and reopened around rotation — Windows will not rename a file with
 * an open handle — and its internal buffer can still hold lines at `before-quit`
 * with no synchronous way to be sure they landed. Batched, a flush is one
 * syscall per quarter-second for a few kilobytes; the remaining blocking is
 * proportional to bytes rather than lines, and in exchange rotation stays a
 * plain rename and shutdown stays a guarantee rather than a race. A crash
 * cannot lose an error, because errors do not wait.
 */
class LogSink {
  readonly #filePath: string;
  #pending: string[] = [];
  #pendingBytes = 0;
  /** Tracked rather than stat-ed; seeded once from whatever is already there. */
  #bytes = 0;
  #timer: NodeJS.Timeout | undefined;
  #writable = true;

  constructor(filePath: string) {
    this.#filePath = filePath;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      // Created now, empty, rather than on the first flush. `logger.filePath`
      // is shown in the About dialog and the diagnostics, and a path that does
      // not exist yet is a worse answer than an empty file — buffering was
      // meant to change when lines land, not whether the log is findable.
      appendFileSync(filePath, '', 'utf8');
      this.#bytes = statSync(filePath).size;
    } catch (cause) {
      // Whatever went wrong here shows up again on the first flush, which is
      // where it is handled; starting from a size of 0 is the safe assumption.
      this.#bytes = 0;
      void cause;
    }
  }

  /**
   * Queues a line. `urgent` writes through immediately — an error is the line
   * you need after a crash, and a crash is precisely what empties the buffer
   * without writing it.
   */
  write(line: string, urgent: boolean): void {
    if (!this.#writable) {
      return;
    }
    this.#pending.push(line);
    this.#pendingBytes += line.length + 1;

    if (urgent || this.#pendingBytes >= MAX_BUFFERED_BYTES) {
      this.flush();
      return;
    }
    if (this.#timer === undefined) {
      this.#timer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
      // Never a reason to keep the process alive; the quit path flushes.
      this.#timer.unref?.();
    }
  }

  /** Writes everything buffered. Safe to call at any time, including on quit. */
  flush(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#pending.length === 0 || !this.#writable) {
      return;
    }
    const payload = `${this.#pending.join('\n')}\n`;
    this.#pending = [];
    this.#pendingBytes = 0;

    try {
      this.#rotateIfLarge();
      appendFileSync(this.#filePath, payload, 'utf8');
      this.#bytes += Buffer.byteLength(payload);
    } catch (cause) {
      // A broken log sink must never take the app down; fall back to the console once.
      this.#writable = false;
      console.error('Logging to disk disabled after a write failure.', cause);
    }
  }

  /**
   * Rotates on the size this sink has been keeping itself, which is why there is
   * no `statSync` here. Nothing holds the file open, so the rename is a rename.
   */
  #rotateIfLarge(): void {
    if (this.#bytes < MAX_LOG_BYTES) {
      return;
    }
    try {
      renameSync(this.#filePath, `${this.#filePath}.1`);
    } catch {
      return; // nothing there yet, or someone else has it — keep appending
    }
    this.#bytes = 0;
  }
}

/** One sink per file, so child scopes share a buffer instead of racing one. */
const sinks = new Map<string, LogSink>();

function sinkFor(filePath: string): LogSink {
  let sink = sinks.get(filePath);
  if (sink === undefined) {
    sink = new LogSink(filePath);
    sinks.set(filePath, sink);
  }
  return sink;
}

/**
 * Writes out every buffered line, for `before-quit`.
 *
 * Synchronous on purpose: the whole value of buffering is lost if the last
 * thing the app does before exiting is lose the reason it exited.
 */
export function flushLogs(): void {
  for (const sink of sinks.values()) {
    sink.flush();
  }
}

export class Logger {
  readonly #options: LoggerOptions;
  readonly #scope: string;
  readonly #sink: LogSink;

  constructor(options: LoggerOptions, scope = 'main') {
    this.#options = options;
    this.#scope = scope;
    this.#sink = sinkFor(options.logFilePath);
  }

  get filePath(): string {
    return this.#options.logFilePath;
  }

  /** A logger writing to the same file with a different scope tag. */
  child(scope: string): Logger {
    return new Logger(this.#options, `${this.#scope}:${scope}`);
  }

  error(message: string, context?: unknown): void {
    this.log('error', message, context);
  }

  warn(message: string, context?: unknown): void {
    this.log('warn', message, context);
  }

  info(message: string, context?: unknown): void {
    this.log('info', message, context);
  }

  debug(message: string, context?: unknown): void {
    this.log('debug', message, context);
  }

  log(level: LogLevel, message: string, context?: unknown): void {
    if (!isLevelEnabled(level, this.#options.level)) {
      return;
    }
    const record: LogRecord = {
      time: new Date().toISOString(),
      level,
      scope: this.#scope,
      message: redactString(message),
      ...(context === undefined ? {} : { context: redact(context) }),
    };

    if (this.#options.mirrorToConsole) {
      const line = `[${record.time}] ${level.toUpperCase().padEnd(5)} ${record.scope} ${record.message}`;
      // eslint-disable-next-line no-console -- the console is the dev-time log sink
      console[level === 'debug' ? 'log' : level](line, record.context ?? '');
    }
    this.#sink.write(JSON.stringify(record), level === 'error');
  }

  /** Forces this logger's file to disk. Exposed for tests and the quit path. */
  flush(): void {
    this.#sink.flush();
  }
}

export function createLogger(userDataPath: string, isDevelopment: boolean): Logger {
  return new Logger({
    logFilePath: path.join(userDataPath, 'logs', 'main.log'),
    level: isDevelopment ? 'debug' : 'info',
    mirrorToConsole: isDevelopment,
  });
}
