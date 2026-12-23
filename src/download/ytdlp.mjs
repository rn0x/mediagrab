import { runProcess } from './runner.mjs';

const PROGRESS_MARKER = '__YTDLP_PROGRESS__';

function parseNumber(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s || s === 'NA' || s === 'None' || s === 'N/A') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function parseProgressLine(line) {
  if (typeof line !== 'string' || !line.startsWith(PROGRESS_MARKER)) return null;
  const parts = line.slice(PROGRESS_MARKER.length).split('|');
  const downloaded = parseNumber(parts[0]) || 0;
  const total = parseNumber(parts[1]) ?? parseNumber(parts[2]);
  const speed = parseNumber(parts[3]);
  const eta = parseNumber(parts[4]);
  const percent = total && total > 0 ? Math.max(0, Math.min(100, (downloaded / total) * 100)) : 0;
  return { downloaded, total: total || null, speed: speed || null, eta: eta || null, percent };
}

export function buildVideoSelector(height) {
  const h = Number(height) > 0 ? `[height<=${Number(height)}]` : '';
  return [
    `bv*${h}[vcodec^=avc1]+ba[ext=m4a]`,
    `bv*${h}[ext=mp4]+ba[ext=m4a]`,
    `bv*${h}+ba`,
    `b${h}`,
    'b',
  ].join('/');
}

export function buildYtDlpArgs({ url, platform, workDir, mode, height, settings, tools, config }) {
  const args = [
    '--ignore-config',
    '--no-playlist',
    '--newline',
    '--no-colors',
    '--no-mtime',
    '--socket-timeout',
    '20',
    '--retries',
    '3',
    '--retry-sleep',
    'http:exp=2:20',
    '--fragment-retries',
    '3',
    '--extractor-retries',
    '3',
    '--retry-sleep',
    'extractor:exp=5:30',
    '-N',
    String(Math.max(1, Number(settings.concurrentFragments) || 4)),
    '-P',
    workDir,
    '-o',
    '%(id)s.%(ext)s',
    '--write-info-json',
    '--progress-template',
    `download:${PROGRESS_MARKER}%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s`,
  ];

  if (settings.useAria2 && tools.hasAria2c && tools.hasAria2c()) {
    args.push(
      '--downloader',
      'aria2c',
      '--downloader',
      'dash,m3u8:native',
      '--downloader-args',
      'aria2c:-x 8 -s 8 -k 1M --max-tries=3 --retry-wait=2',
    );
  }

  if (mode === 'audio') {
    args.push(
      '-f',
      'ba/b',
      '-x',
      '--audio-format',
      String(settings.audioFormat || 'mp3'),
      '--audio-quality',
      String(settings.audioBitrate || '192K'),
    );
  } else {
    args.push(
      '-f',
      buildVideoSelector(height ?? settings.maxVideoHeight),
      '--merge-output-format',
      'mp4',
      '--remux-video',
      'mp4',
    );
  }

  const cookieFile = tools.cookieFileFor?.(platform);
  if (cookieFile) args.push('--cookies', cookieFile);
  if (config.proxyUrl) args.push('--proxy', config.proxyUrl);
  if (config.potProviderUrl) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${config.potProviderUrl}`);
  }

  args.push('--', url);
  return args;
}

export async function runYtDlp({ tools, config, url, platform, workDir, mode, height, settings, signal, timeoutMs, onProgress, logger }) {
  const args = buildYtDlpArgs({ url, platform, workDir, mode, height, settings, tools, config });
  const command = tools.resolveYtDlp();
  logger?.debug?.('yt-dlp start', { url, mode, height: height ?? null, command });

  const result = await runProcess({
    command,
    args,
    cwd: workDir,
    env: tools.childEnv(),
    timeoutMs: timeoutMs || 10 * 60_000,
    signal,
    label: 'yt-dlp',
    onStdoutLine: (line) => {
      if (!onProgress) return;
      const parsed = parseProgressLine(line);
      if (parsed) {
        try {
          onProgress(parsed);
        } catch {
          /* ignore progress callback errors */
        }
      }
    },
  });
  return result;
}
