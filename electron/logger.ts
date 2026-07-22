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

export class Logger {
  readonly #options: LoggerOptions;
  readonly #scope: string;
  #writable = true;

  constructor(options: LoggerOptions, scope = 'main') {
    this.#options = options;
    this.#scope = scope;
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
    this.#appendLine(JSON.stringify(record));
  }

  #appendLine(line: string): void {
    if (!this.#writable) {
      return;
    }
    try {
      mkdirSync(path.dirname(this.#options.logFilePath), { recursive: true });
      this.#rotateIfLarge();
      appendFileSync(this.#options.logFilePath, `${line}\n`, 'utf8');
    } catch (cause) {
      // A broken log sink must never take the app down; fall back to the console once.
      this.#writable = false;
      console.error('Logging to disk disabled after a write failure.', cause);
    }
  }

  #rotateIfLarge(): void {
    try {
      if (statSync(this.#options.logFilePath).size < MAX_LOG_BYTES) {
        return;
      }
    } catch {
      return; // no file yet
    }
    renameSync(this.#options.logFilePath, `${this.#options.logFilePath}.1`);
  }
}

export function createLogger(userDataPath: string, isDevelopment: boolean): Logger {
  return new Logger({
    logFilePath: path.join(userDataPath, 'logs', 'main.log'),
    level: isDevelopment ? 'debug' : 'info',
    mirrorToConsole: isDevelopment,
  });
}
