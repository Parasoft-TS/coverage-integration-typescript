export type CoverageLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'off';
export type CoverageLogSink = (level: Exclude<CoverageLogLevel, 'off'>, message: string) => void | Promise<void>;

type Fields = Readonly<Record<string, string | number | boolean | undefined>>;

const priorities = { debug: 10, info: 20, warn: 30, error: 40, off: Infinity };

export function createCoverageLogger(options: {
  level?: CoverageLogLevel;
  sink?: CoverageLogSink;
  secrets?: readonly string[];
} = {}) {
  const level = options.level ?? process.env.PARASOFT_COVERAGE_LOG_LEVEL ?? 'info';
  if (!Object.hasOwn(priorities, level)) {
    throw new Error('PARASOFT_COVERAGE_LOG_LEVEL must be debug, info, warn, error, or off.');
  }
  const threshold = priorities[level as CoverageLogLevel];
  const secrets = [...new Set((options.secrets ?? []).filter(Boolean))].sort((left, right) => right.length - left.length);
  const sanitize = (value: string) => {
    for (const secret of secrets) value = value.split(secret).join('[REDACTED]');
    return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 512);
  };
  const sink: CoverageLogSink = options.sink ?? ((entryLevel, message) => console[entryLevel](message));
  const log = (entryLevel: Exclude<CoverageLogLevel, 'off'>, message: string, fields: Fields = {}) => {
    if (priorities[entryLevel] < threshold) return;
    try {
      const details = Object.entries(fields).filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}=${JSON.stringify(typeof value === 'string' ? sanitize(value) : value)}`);
      const output = `[parasoft.coverage.integration] ${entryLevel.toUpperCase()} ${sanitize(message)}${details.length ? ' ' + details.join(' ') : ''}`;
      Promise.resolve(sink(entryLevel, output)).catch(() => {});
    } catch {}
  };
  return {
    debug: (message: string, fields?: Fields) => log('debug', message, fields),
    info: (message: string, fields?: Fields) => log('info', message, fields),
    warn: (message: string, fields?: Fields) => log('warn', message, fields),
    error: (message: string, fields?: Fields) => log('error', message, fields),
  };
}