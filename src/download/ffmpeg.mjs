import path from 'node:path';
import fsp from 'node:fs/promises';
import { runProcess } from './runner.mjs';
import { fileSize, ensureDir } from '../util/fs.mjs';
import { AppError } from '../core/errors.mjs';

export function isVideoExt(file) {
  return /\.(mp4|m4v|mov|webm|mkv|avi|flv|ts|3gp|mpg|mpeg)$/i.test(file);
}

const CODECS = {
  mp3: { ext: 'mp3', args: ['-c:a', 'libmp3lame'] },
  m4a: { ext: 'm4a', args: ['-c:a', 'aac'] },
  opus: { ext: 'opus', args: ['-c:a', 'libopus'] },
};

/** ffprobe a media file. Returns null when probing fails. */
export async function probeMedia({ file, tools, signal }) {
  const command = tools.resolveFfprobe();
  const result = await runProcess({
    command,
    args: ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    env: tools.childEnv(),
    timeoutMs: 25_000,
    signal,
    label: 'ffprobe',
  });
  if (result.code !== 0 || result.spawnError) return null;
  try {
    const data = JSON.parse(result.stdoutTail);
    const streams = Array.isArray(data.streams) ? data.streams : [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    const fmt = data.format || {};
    const duration = Number(fmt.duration || video?.duration || audio?.duration || 0) || null;
    return {
      duration,
      size: Number(fmt.size || 0) || null,
      formatName: String(fmt.format_name || ''),
      videoCodec: video?.codec_name || null,
      audioCodec: audio?.codec_name || null,
      width: Number(video?.width || 0) || null,
      height: Number(video?.height || 0) || null,
    };
  } catch {
    return null;
  }
}

/** Stream-copy remux into mp4 (no re-encode => fast and low memory). */
export async function remuxToMp4({ input, output, tools, signal }) {
  const command = tools.resolveFfmpeg();
  const result = await runProcess({
    command,
    args: ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-c', 'copy', '-movflags', '+faststart', output],
    env: tools.childEnv(),
    timeoutMs: 120_000,
    signal,
    label: 'ffmpeg-remux',
  });
  if (result.code !== 0 || result.spawnError || result.timedOut) return false;
  return (await fileSize(output)) > 0;
}

/**
 * Extract audio tracks from video files with ffmpeg.
 * Returns list of output file paths.
 */
export async function extractAudioFiles({ inputs, outDir, format = 'mp3', bitrate = '192K', tools, signal }) {
  const codec = CODECS[format] || CODECS.mp3;
  await ensureDir(outDir);
  const outputs = [];
  let lastStderr = '';
  let index = 0;
  for (const input of inputs) {
    index += 1;
    const base = path.basename(input).replace(/\.[^.]+$/, '').slice(0, 60) || `audio-${index}`;
    const output = path.join(outDir, `${index}-${base}.${codec.ext}`);
    const command = tools.resolveFfmpeg();
    const result = await runProcess({
      command,
      args: [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        input,
        '-vn',
        ...codec.args,
        '-b:a',
        String(bitrate || '192K'),
        output,
      ],
      env: tools.childEnv(),
      timeoutMs: 5 * 60_000,
      signal,
      label: 'ffmpeg-audio',
    });
    if (result.code === 0 && !result.timedOut && !result.spawnError) {
      if ((await fileSize(output)) > 0) outputs.push(output);
    } else if (result.aborted) {
      throw new AppError('INTERNAL', { raw: result.stderrTail, engine: 'ffmpeg' });
    } else {
      lastStderr = result.stderrTail || '';
      await fsp.rm(output, { force: true }).catch(() => {});
    }
  }
  if (outputs.length === 0) {
    if (/does not contain any stream|matches no streams|no audio|output file .* does not contain/i.test(lastStderr)) {
      throw new AppError('NO_AUDIO', { raw: lastStderr, engine: 'ffmpeg' });
    }
    throw new AppError('EXTRACTOR_ERROR', { raw: lastStderr || 'ffmpeg audio extraction produced no files', engine: 'ffmpeg' });
  }
  return outputs;
}
