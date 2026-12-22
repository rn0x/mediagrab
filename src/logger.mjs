import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

let currentLevel = LEVELS.info;
let stream = null;

export function initLogger({ level = 'info', file = null, maxFileBytes = 10 * 1024 * 1024 } = {}) {
  currentLevel = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > maxFileBytes) {
      try {
        fs.renameSync(file, `${file}.1`);
      } catch {
        /* ignore rotation errors */
      }
    }
    stream = fs.createWriteStream(file, { flags: 'a' });
    stream.on('error', () => {
      stream = null;
    });
  } catch {
    stream = null;
  }
}

export function closeLogger() {
  try {
    stream?.end();
  } catch {
    /* ignore */
  }
  stream = null;
}

function stringifyMeta(meta) {
  if (meta === undefined) return '';
  if (meta instanceof Error) return ` ${meta.message}`;
  try {
    const seen = new WeakSet();
    return ` ${JSON.stringify(meta, (_key, value) => {
      if (value instanceof Error) {
        return { name: value.name, message: value.message, code: value.code, stack: value.stack?.split('\n').slice(0, 4).join(' | ') };
      }
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
      }
      if (typeof value === 'bigint') return value.toString();
      return value;
    })}`;
  } catch {
    return '';
  }
}

function write(level, message, meta) {
  if (LEVELS[level] < currentLevel) return;
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}${stringifyMeta(meta)}`;
  try {
    if (level === 'error' || level === 'warn') console.error(line);
    else console.log(line);
  } catch {
    /* ignore console errors */
  }
  if (stream) {
    try {
      stream.write(`${line}\n`);
    } catch {
      /* ignore write errors (e.g. EPIPE) */
    }
  }
}

function makeLogger(prefix) {
  const tag = prefix ? `[${prefix}] ` : '';
  return {
    debug: (msg, meta) => write('debug', `${tag}${msg}`, meta),
    info: (msg, meta) => write('info', `${tag}${msg}`, meta),
    warn: (msg, meta) => write('warn', `${tag}${msg}`, meta),
    error: (msg, meta) => write('error', `${tag}${msg}`, meta),
    child: (childPrefix) => makeLogger(prefix ? `${prefix}:${childPrefix}` : childPrefix),
  };
}

export const logger = makeLogger('');
