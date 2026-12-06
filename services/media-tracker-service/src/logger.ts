/** Minimal structured logger; no dependencies, one JSON line per record. */

export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug';

const RANK: Record<Exclude<LogLevel, 'silent'>, number> = {
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

export interface Logger {
  error(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export function isLogLevel(value: string): value is LogLevel {
  return value === 'silent' || value in RANK;
}

export function createLogger(level: LogLevel = 'info'): Logger {
  const threshold = level === 'silent' ? 0 : RANK[level];

  const write = (entryLevel: Exclude<LogLevel, 'silent'>, message: string, meta?: Record<string, unknown>): void => {
    if (RANK[entryLevel] > threshold) return;
    const line: Record<string, unknown> = {
      time: new Date().toISOString(),
      level: entryLevel,
      message,
      ...meta,
    };
    const text = JSON.stringify(line);
    if (entryLevel === 'error') process.stderr.write(`${text}\n`);
    else process.stdout.write(`${text}\n`);
  };

  return {
    error: (message, meta) => write('error', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    info: (message, meta) => write('info', message, meta),
    debug: (message, meta) => write('debug', message, meta),
  };
}
