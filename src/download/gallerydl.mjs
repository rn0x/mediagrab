import { runProcess } from './runner.mjs';

const VIDEO_FILTER = "extension in ('mp4','m4v','mov','webm','mkv')";

export function buildGalleryDlArgs({ url, platform, workDir, settings, tools, config, extractAudio = false, maxItems = 20 }) {
  const args = [
    '--config-ignore',
    '-w',
    '--no-colors',
    '--no-mtime',
    '--no-part',
    '-d',
    workDir,
    '-R',
    '2',
    '--http-timeout',
    '20',
    '--range',
    `1-${Math.max(1, Number(maxItems) || 20)}`,
    '--write-metadata',
  ];

  if (extractAudio) {
    args.push('--filter', VIDEO_FILTER);
  }

  const cookieFile = tools.cookieFileFor?.(platform);
  if (cookieFile) args.push('-C', cookieFile);
  if (config.proxyUrl) args.push('--proxy', config.proxyUrl);

  args.push('--', url);
  return args;
}

export async function runGalleryDl({ tools, config, url, platform, workDir, settings, signal, timeoutMs, extractAudio = false, maxItems = 20, logger }) {
  const args = buildGalleryDlArgs({ url, platform, workDir, settings, tools, config, extractAudio, maxItems });
  const command = tools.resolveGalleryDl();
  logger?.debug?.('gallery-dl start', { url, extractAudio, command });

  return runProcess({
    command,
    args,
    cwd: workDir,
    env: tools.childEnv(),
    timeoutMs: timeoutMs || 10 * 60_000,
    signal,
    label: 'gallery-dl',
  });
}
