import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

// Load .env (Node >= 20.12 has process.loadEnvFile). Existing env vars win.
try {
  const envPath = path.join(ROOT_DIR, '.env');
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
} catch (err) {
  console.warn(`[config] Could not load .env: ${err.message}`);
}

const env = process.env;

function toBool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function toInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseAdminIds(raw) {
  return String(raw || '')
    .split(/[,\s]+/)
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}

const dataDir = path.resolve(env.DATA_DIR || path.join(ROOT_DIR, 'data'));
const telegramApiRoot = (env.TELEGRAM_API_ROOT || '').trim().replace(/\/+$/, '');

export const config = {
  appName: 'MediaGrab',
  rootDir: ROOT_DIR,
  appVersion: '1.0.0',
  dataDir,
  dbFile: path.join(dataDir, 'bot.sqlite'),
  filesDir: path.join(dataDir, 'files'),
  workDir: path.join(dataDir, 'work'),
  cookiesDir: path.join(dataDir, 'cookies'),
  toolsDir: path.join(dataDir, 'tools'),
  logsDir: path.join(dataDir, 'logs'),
  heartbeatFile: path.join(dataDir, 'heartbeat'),

  botToken: (env.BOT_TOKEN || '').trim(),
  adminIds: parseAdminIds(env.ADMIN_IDS),
  telegramApiRoot,
  localBotApi: Boolean(telegramApiRoot),
  autoMaxFileSizeMb: telegramApiRoot ? 2000 : 50,

  proxyUrl: (env.PROXY_URL || '').trim(),
  potProviderUrl: (env.POT_PROVIDER_URL || '').trim(),
  githubToken: (env.GITHUB_TOKEN || '').trim(),

  toolsPipVenv: (env.TOOLS_PIP_VENV || '').trim(),
  pythonBin: (env.PYTHON_BIN || '').trim(),
  toolOverrides: {
    ytDlp: (env.YTDLP_PATH || '').trim(),
    galleryDl: (env.GALLERYDL_PATH || '').trim(),
    ffmpeg: (env.FFMPEG_PATH || '').trim(),
    ffprobe: (env.FFPROBE_PATH || '').trim(),
    deno: (env.DENO_PATH || '').trim(),
  },

  autoUpdateTools: toBool(env.AUTO_UPDATE_TOOLS, true),
  autoUpdateFfmpeg: toBool(env.AUTO_UPDATE_FFMPEG, true),
  updateIntervalHours: Math.max(1, toInt(env.AUTO_UPDATE_INTERVAL_HOURS, 24)),
  ffmpegUpdateIntervalHours: Math.max(1, toInt(env.FFMPEG_UPDATE_INTERVAL_HOURS, 168)),

  workerConcurrency: Math.max(1, Math.min(8, toInt(env.WORKER_CONCURRENCY, 2))),
  logLevel: (env.LOG_LEVEL || 'info').trim().toLowerCase(),
  defaultTimezone: (env.TZ || 'Asia/Riyadh').trim(),
  skipToolsBootstrap: toBool(env.SKIP_TOOLS_BOOTSTRAP, false),
};

export function requireBotToken() {
  if (!config.botToken) {
    throw new Error('BOT_TOKEN is missing. Set it in .env or the environment.');
  }
  if (config.adminIds.length === 0) {
    throw new Error('ADMIN_IDS is missing. Set at least one numeric Telegram user ID.');
  }
}

export function ensureDataDirs() {
  for (const dir of [
    config.dataDir,
    config.filesDir,
    config.workDir,
    config.cookiesDir,
    config.toolsDir,
    config.logsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
