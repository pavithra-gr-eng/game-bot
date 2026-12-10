/**
 * Structured logger with an in-memory ring buffer used by the observability API.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogRecord {
  ts: string;
  level: LogLevel;
  component: string;
  message: string;
  data?: Record<string, unknown>;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export class LogBuffer {
  private records: LogRecord[] = [];
  constructor(private readonly capacity = 2000) {}

  push(record: LogRecord): void {
    this.records.push(record);
    if (this.records.length > this.capacity) this.records.splice(0, this.records.length - this.capacity);
  }

  list(opts: { limit?: number; level?: LogLevel; component?: string } = {}): LogRecord[] {
    const min = opts.level ? LEVEL_ORDER[opts.level] : 0;
    const filtered = this.records.filter(
      (r) => LEVEL_ORDER[r.level] >= min && (!opts.component || r.component.startsWith(opts.component)),
    );
    return filtered.slice(-(opts.limit ?? 200)).reverse();
  }
}

export const globalLogBuffer = new LogBuffer();

export class Logger {
  constructor(
    private readonly component: string,
    private readonly buffer: LogBuffer = globalLogBuffer,
    private readonly minLevel: LogLevel = (process.env.LOG_LEVEL as LogLevel) || 'info',
    private readonly echo: boolean = process.env.LOG_SILENT !== '1',
  ) {}

  child(name: string): Logger {
    return new Logger(`${this.component}.${name}`, this.buffer, this.minLevel, this.echo);
  }

  private log(level: LogLevel, message: string, data?: Record<string, unknown>): void {
    const record: LogRecord = { ts: new Date().toISOString(), level, component: this.component, message, data };
    this.buffer.push(record);
    if (this.echo && LEVEL_ORDER[level] >= LEVEL_ORDER[this.minLevel]) {
      const line = `[${record.ts}] ${level.toUpperCase()} ${this.component}: ${message}`;
      const extra = data ? ` ${safeJson(data)}` : '';
      (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line + extra);
    }
  }

  debug(m: string, d?: Record<string, unknown>) { this.log('debug', m, d); }
  info(m: string, d?: Record<string, unknown>) { this.log('info', m, d); }
  warn(m: string, d?: Record<string, unknown>) { this.log('warn', m, d); }
  error(m: string, d?: Record<string, unknown>) { this.log('error', m, d); }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return '[unserializable]';
  }
}

export function createLogger(component: string): Logger {
  return new Logger(component);
}
