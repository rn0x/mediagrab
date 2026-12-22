import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { runProcess } from '../download/runner.mjs';
import { ensureDir, removeDir, pathExists, atomicReplace, readJson, writeJsonAtomic, listFilesRecursive, fileSize } from '../util/fs.mjs';
import { logger as rootLogger } from '../logger.mjs';
import { t } from '../i18n/index.mjs';

const UA = 'media-downloader-bot/1.0 (+https://github.com/)';
const IS_WIN = process.platform === 'win32';

function normalizeVer(value) {
  return String(value || '')
    .trim()
    .replace(/^v/i, '')
    .split(/\s+/)[0];
}

export function compareVersions(a, b) {
  const pa = normalizeVer(a).split(/[.\-+]/).filter(Boolean);
  const pb = normalizeVer(b).split(/[.\-+]/).filter(Boolean);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

export function whichSync(command) {
  if (!command) return null;
  if (command.includes('/') || command.includes('\\')) {
    try {
      return fs.statSync(command).isFile() ? command : null;
    } catch {
      return null;
    }
  }
  const exts = IS_WIN ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : [''];
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((d) => d.replace(/^"|"$/g, ''))
    .filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command.toLowerCase().endsWith(ext.toLowerCase()) ? command : `${command}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

function selectYtDlpAsset() {
  const arch = process.arch;
  if (IS_WIN) {
    if (arch === 'x64') return 'yt-dlp.exe';
    if (arch === 'arm64') return 'yt-dlp_arm64.exe';
    if (arch === 'ia32') return 'yt-dlp_x86.exe';
  } else if (process.platform === 'darwin') {
    return 'yt-dlp_macos';
  } else if (process.platform === 'linux') {
    if (arch === 'x64') return 'yt-dlp_linux';
    if (arch === 'arm64') return 'yt-dlp_linux_aarch64';
  }
  return null;
}

function selectDenoAsset() {
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const plat = { win32: 'pc-windows-msvc', linux: 'unknown-linux-gnu', darwin: 'apple-darwin' }[process.platform];
  if (!arch || !plat) return null;
  return `deno-${arch}-${plat}.zip`;
}

function selectFfmpegAsset(assets) {
  const candidates = [];
  if (IS_WIN) {
    candidates.push('ffmpeg-master-latest-win64-gpl.zip');
    if (process.arch === 'arm64') candidates.unshift('ffmpeg-master-latest-winarm64-gpl.zip');
  } else if (process.platform === 'linux') {
    if (process.arch === 'arm64') candidates.push('ffmpeg-master-latest-linuxarm64-gpl.tar.xz');
    candidates.push('ffmpeg-master-latest-linux64-gpl.tar.xz');
  }
  for (const name of candidates) {
    const found = assets.find((a) => a.name === name);
    if (found) return found;
  }
  return null;
}

export class ToolManager {
  constructor({ config, logger = rootLogger, settings = null, notifier = null }) {
    this.config = config;
    this.log = logger;
    this.settings = settings;
    this.notifier = notifier;
    this.toolsDir = config.toolsDir;
    this.stateFile = path.join(this.toolsDir, 'state.json');
    this.venvDir = path.join(this.toolsDir, 'venv');
    this.pipVenv = config.toolsPipVenv;
    this.mode = 'release';
    this.state = { checkedAt: 0, ffmpegCheckedAt: 0, ffmpegDigest: null, lastUpdateSummary: null };
    this.versions = { ytDlp: null, galleryDl: null, ffmpeg: null, deno: null };
    this._versionsAt = 0;
    this._whichCache = new Map();
    this._updating = null;
    this._python = null;
  }

  async init() {
    await ensureDir(this.toolsDir);
    const loaded = await readJson(this.stateFile, null);
    if (loaded && typeof loaded === 'object') this.state = { ...this.state, ...loaded };
    if (this.pipVenv && fs.existsSync(this.pipVenv)) this.mode = 'pip';
  }

  // ---------- path resolution ----------

  managedPath(name) {
    return path.join(this.toolsDir, IS_WIN ? `${name}.exe` : name);
  }

  venvBinPath(name) {
    return path.join(this.venvDir, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? `${name}.exe` : name);
  }

  venvPythonPath() {
    return path.join(this.venvDir, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
  }

  pipVenvPythonPath() {
    return path.join(this.pipVenv, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
  }

  resolveYtDlp() {
    if (this.config.toolOverrides.ytDlp) return this.config.toolOverrides.ytDlp;
    if (this.mode === 'pip') {
      const p = path.join(this.pipVenv, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'yt-dlp.exe' : 'yt-dlp');
      if (fs.existsSync(p)) return p;
    }
    const managed = this.managedPath('yt-dlp');
    if (fs.existsSync(managed)) return managed;
    return whichSync('yt-dlp') || managed;
  }

  resolveGalleryDl() {
    if (this.config.toolOverrides.galleryDl) return this.config.toolOverrides.galleryDl;
    const managed = this.venvBinPath('gallery-dl');
    if (fs.existsSync(managed)) return managed;
    if (this.mode === 'pip') {
      const p = path.join(this.pipVenv, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'gallery-dl.exe' : 'gallery-dl');
      if (fs.existsSync(p)) return p;
    }
    return whichSync('gallery-dl') || managed;
  }

  resolveFfmpeg() {
    if (this.config.toolOverrides.ffmpeg) return this.config.toolOverrides.ffmpeg;
    const managed = this.managedPath('ffmpeg');
    if (fs.existsSync(managed)) return managed;
    return whichSync('ffmpeg') || managed;
  }

  resolveFfprobe() {
    if (this.config.toolOverrides.ffprobe) return this.config.toolOverrides.ffprobe;
    const managed = this.managedPath('ffprobe');
    if (fs.existsSync(managed)) return managed;
    const sibling = path.join(path.dirname(this.resolveFfmpeg()), IS_WIN ? 'ffprobe.exe' : 'ffprobe');
    if (fs.existsSync(sibling)) return sibling;
    return whichSync('ffprobe') || managed;
  }

  resolveDeno() {
    if (this.config.toolOverrides.deno) return this.config.toolOverrides.deno;
    if (this.mode === 'pip') {
      const p = path.join(this.pipVenv, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'deno.exe' : 'deno');
      if (fs.existsSync(p)) return p;
    }
    const managed = this.managedPath('deno');
    if (fs.existsSync(managed)) return managed;
    return whichSync('deno') || managed;
  }

  /** Python interpreter that has yt_dlp available (used by the TikTok photo helper). */
  resolvePython() {
    if (this.mode === 'pip') {
      const p = this.pipVenvPythonPath();
      if (fs.existsSync(p)) return p;
    }
    const vp = this.venvPythonPath();
    if (fs.existsSync(vp)) return vp;
    return whichSync('python3') || whichSync('python') || whichSync('py') || null;
  }

  hasAria2c() {
    if (!this._whichCache.has('aria2c')) this._whichCache.set('aria2c', Boolean(whichSync('aria2c')));
    return this._whichCache.get('aria2c');
  }

  cookieFileFor(platform) {
    try {
      const file = path.join(this.config.cookiesDir, `${platform}.txt`);
      const st = fs.statSync(file);
      return st.isFile() && st.size > 0 ? file : null;
    } catch {
      return null;
    }
  }

  childEnv() {
    const extraDirs = [this.toolsDir];
    const venvBin = path.join(this.venvDir, IS_WIN ? 'Scripts' : 'bin');
    if (fs.existsSync(venvBin)) extraDirs.push(venvBin);
    if (this.mode === 'pip') {
      const pipBin = path.join(this.pipVenv, IS_WIN ? 'Scripts' : 'bin');
      if (fs.existsSync(pipBin)) extraDirs.push(pipBin);
    }
    const env = {
      ...process.env,
      PATH: `${extraDirs.join(path.delimiter)}${path.delimiter}${process.env.PATH || ''}`,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      NO_COLOR: '1',
    };
    if (this.config.proxyUrl) {
      env.HTTP_PROXY = this.config.proxyUrl;
      env.HTTPS_PROXY = this.config.proxyUrl;
      env.http_proxy = this.config.proxyUrl;
      env.https_proxy = this.config.proxyUrl;
    }
    return env;
  }

  // ---------- version detection ----------

  async _runVersion(command, args, { timeoutMs = 20_000 } = {}) {
    if (!command) return null;
    const res = await runProcess({ command, args, env: this.childEnv(), timeoutMs });
    if (res.spawnError || res.timedOut || res.code !== 0) return null;
    return (res.stdoutTail || res.stderrTail || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || null;
  }

  async refreshVersions() {
    const [yt, gal, ff, ffprobe, deno] = await Promise.all([
      this._runVersion(this.resolveYtDlp(), ['--version']),
      this._runVersion(this.resolveGalleryDl(), ['--version']),
      this._runVersion(this.resolveFfmpeg(), ['-version']),
      this._runVersion(this.resolveFfprobe(), ['-version']),
      this._runVersion(this.resolveDeno(), ['--version']),
    ]);
    const denoMatch = deno?.match(/deno\s+([\d.]+)/i);
    this.versions = {
      ytDlp: yt ? normalizeVer(yt) : null,
      galleryDl: gal ? normalizeVer(gal) : null,
      ffmpeg: ff ? ff.replace(/^ffmpeg version\s+/i, '').split(' ')[0].slice(0, 40) : null,
      ffprobe: ffprobe ? 'ok' : null,
      deno: denoMatch ? denoMatch[1] : deno ? normalizeVer(deno) : null,
    };
    this._versionsAt = Date.now();
    return this.versions;
  }

  async getVersions(force = false) {
    if (force || Date.now() - this._versionsAt > 60_000) await this.refreshVersions();
    return this.versions;
  }

  async _hasBinary(command, args) {
    return Boolean(await this._runVersion(command, args));
  }

  // ---------- network helpers ----------

  _headers(extra = {}) {
    const headers = { 'user-agent': UA, ...extra };
    if (this.config.githubToken) headers.authorization = `Bearer ${this.config.githubToken}`;
    return headers;
  }

  async fetchJson(url, timeoutMs = 30_000) {
    const res = await fetch(url, { headers: this._headers({ accept: 'application/vnd.github+json' }), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${url}${body ? `: ${body.slice(0, 160)}` : ''}`);
    }
    return res.json();
  }

  async fetchText(url, timeoutMs = 30_000) {
    const res = await fetch(url, { headers: this._headers(), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.text();
  }

  async githubRelease(repo, tag = null) {
    const url = tag
      ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
      : `https://api.github.com/repos/${repo}/releases/latest`;
    return this.fetchJson(url);
  }

  async downloadFile(url, destPath, { expectedSha256 = null, timeoutMs = 10 * 60_000, label = 'file', onProgress = null } = {}) {
    await ensureDir(path.dirname(destPath));
    const res = await fetch(url, { redirect: 'follow', headers: this._headers(), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}) for ${label}`);
    const total = Number(res.headers.get('content-length')) || 0;
    let downloaded = 0;
    let lastPct = -1;
    const hash = crypto.createHash('sha256');
    const nodeStream = Readable.fromWeb(res.body);
    const out = fs.createWriteStream(destPath);
    nodeStream.on('data', (chunk) => {
      hash.update(chunk);
      downloaded += chunk.length;
      if (onProgress) {
        const pct = total ? Math.floor((downloaded / total) * 100) : 0;
        if (pct >= lastPct + 20) {
          lastPct = pct;
          try {
            onProgress({ downloaded, total, pct });
          } catch {
            /* ignore */
          }
        }
      }
    });
    await pipeline(nodeStream, out);
    const sha256 = hash.digest('hex');
    const expected = expectedSha256 ? String(expectedSha256).replace(/^sha256:/i, '').toLowerCase() : null;
    if (expected && expected !== sha256) {
      await fsp.rm(destPath, { force: true }).catch(() => {});
      throw new Error(`Checksum mismatch for ${label}`);
    }
    return { path: destPath, size: downloaded, sha256 };
  }

  async _extractArchive(archive, dest, kind) {
    await ensureDir(dest);
    let command;
    let args;
    if (kind === 'zip') {
      if (IS_WIN) {
        command = 'tar';
        args = ['-xf', archive, '-C', dest];
      } else {
        command = fs.existsSync('/usr/bin/unzip') || whichSync('unzip') ? 'unzip' : 'tar';
        args = command === 'unzip' ? ['-o', '-q', archive, '-d', dest] : ['-xf', archive, '-C', dest];
      }
    } else {
      command = 'tar';
      args = ['-xJf', archive, '-C', dest];
    }
    const res = await runProcess({ command, args, timeoutMs: 5 * 60_000, env: this.childEnv() });
    if (res.spawnError || res.code !== 0) {
      throw new Error(`Failed to extract ${path.basename(archive)}: ${(res.spawnError?.message || res.stderrTail || '').slice(-200)}`);
    }
  }

  _tmpExePath(dest) {
    const suffix = `download-${process.pid}-${Date.now()}`;
    return IS_WIN ? dest.replace(/\.exe$/i, `.${suffix}.exe`) : `${dest}.${suffix}`;
  }

  async _validateBinary(file, args) {
    if (!IS_WIN) await fsp.chmod(file, 0o755).catch(() => {});
    const res = await runProcess({ command: file, args, timeoutMs: 30_000, env: this.childEnv() });
    if (res.spawnError || res.timedOut || res.code !== 0) {
      throw new Error(`Binary validation failed: ${(res.spawnError?.message || res.stderrTail || '').slice(-200)}`);
    }
    return (res.stdoutTail || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'ok';
  }

  async _saveState() {
    await writeJsonAtomic(this.stateFile, this.state).catch((err) => {
      this.log.warn('Failed to persist tools state', { error: err.message });
    });
  }

  // ---------- installers ----------

  async installYtDlp() {
    const channel = this.settings?.get('ytDlpChannel') || 'stable';
    const repo = channel === 'nightly' ? 'yt-dlp/yt-dlp-nightly-builds' : 'yt-dlp/yt-dlp';
    const release = await this.githubRelease(repo);
    const assetName = selectYtDlpAsset();
    if (!assetName) throw new Error(`No yt-dlp release asset for ${process.platform}/${process.arch}`);
    const asset = release.assets.find((a) => a.name === assetName);
    if (!asset) throw new Error(`yt-dlp asset ${assetName} not found in ${release.tag_name}`);

    let expected = asset.digest?.replace(/^sha256:/i, '') || null;
    const sumsAsset = release.assets.find((a) => a.name === 'SHA2-256SUMS');
    if (sumsAsset) {
      try {
        const sums = await this.fetchText(sumsAsset.browser_download_url, 30_000);
        const line = sums
          .split(/\r?\n/)
          .find((l) => l.trim().split(/\s+/).pop()?.replace(/^\*/, '') === assetName);
        if (line) expected = line.trim().split(/\s+/)[0];
      } catch (err) {
        this.log.warn('Could not fetch yt-dlp checksums', { error: err.message });
      }
    }

    const dest = this.managedPath('yt-dlp');
    const tmp = this._tmpExePath(dest);
    this.log.info('Downloading yt-dlp', { version: release.tag_name, channel, asset: assetName });
    try {
      await this.downloadFile(asset.browser_download_url, tmp, { expectedSha256: expected, timeoutMs: 5 * 60_000, label: 'yt-dlp' });
      const version = await this._validateBinary(tmp, ['--version']);
      await atomicReplace(tmp, dest);
      if (!IS_WIN) await fsp.chmod(dest, 0o755).catch(() => {});
      this._whichCache.clear();
      this.log.info('yt-dlp installed', { version });
      return normalizeVer(version);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async findPython() {
    if (this._python) return this._python;
    const candidates = [];
    if (this.config.pythonBin) candidates.push(this.config.pythonBin);
    if (this.mode === 'pip') candidates.push(this.pipVenvPythonPath());
    if (IS_WIN) candidates.push('python', 'py');
    else candidates.push('python3', 'python');
    for (const candidate of candidates) {
      const res = await runProcess({ command: candidate, args: ['--version'], timeoutMs: 10_000 });
      if (!res.spawnError && res.code === 0) {
        this._python = candidate;
        return candidate;
      }
    }
    return null;
  }

  async ensureGalleryVenv({ install = true } = {}) {
    const python = await this.findPython();
    if (!python) throw new Error('Python not found (required to install/update gallery-dl)');
    const venvPython = this.venvPythonPath();
    if (!fs.existsSync(venvPython)) {
      this.log.info('Creating gallery-dl virtual environment', { dir: this.venvDir });
      const res = await runProcess({ command: python, args: ['-m', 'venv', this.venvDir], timeoutMs: 180_000, env: this.childEnv() });
      if (res.spawnError || res.code !== 0) {
        throw new Error(`venv creation failed: ${(res.stderrTail || res.spawnError?.message || '').slice(-300)}`);
      }
    }
    if (install || !fs.existsSync(this.venvBinPath('gallery-dl'))) {
      await this.pipInstallGallery(venvPython);
    }
    return this.venvBinPath('gallery-dl');
  }

  async pipInstallGallery(pythonCmd) {
    this.log.info('Installing/upgrading gallery-dl via pip');
    const res = await runProcess({
      command: pythonCmd,
      args: ['-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade', 'gallery-dl', 'yt-dlp[default,curl-cffi]'],
      timeoutMs: 6 * 60_000,
      env: this.childEnv(),
    });
    if (res.spawnError || res.code !== 0) {
      throw new Error(`pip install gallery-dl failed: ${(res.stderrTail || res.spawnError?.message || '').slice(-400)}`);
    }
    this._whichCache.clear();
  }

  async updateGalleryDl() {
    const python = await this.findPython();
    if (!python) throw new Error('Python not found');
    const venvPython = this.venvPythonPath();
    if (!fs.existsSync(venvPython)) await this.ensureGalleryVenv({ install: false });
    await this.pipInstallGallery(venvPython);
    const version = await this._runVersion(this.venvBinPath('gallery-dl'), ['--version']);
    return version ? normalizeVer(version) : null;
  }

  async pipUpdateAll() {
    const python = this.pipVenvPythonPath();
    if (!fs.existsSync(python)) throw new Error('TOOLS_PIP_VENV python not found');
    const before = { ...this.versions };
    this.log.info('Updating yt-dlp + gallery-dl via pip', { venv: this.pipVenv });
    const res = await runProcess({
      command: python,
      args: ['-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade', 'yt-dlp[default,curl-cffi]', 'gallery-dl'],
      timeoutMs: 10 * 60_000,
      env: this.childEnv(),
    });
    if (res.spawnError || res.code !== 0) {
      throw new Error(`pip update failed: ${(res.stderrTail || res.spawnError?.message || '').slice(-400)}`);
    }
    this._whichCache.clear();
    await this.refreshVersions();
    return { before, after: { ...this.versions } };
  }

  async installDeno() {
    const release = await this.githubRelease('denoland/deno');
    const assetName = selectDenoAsset();
    if (!assetName) throw new Error(`No Deno asset for ${process.platform}/${process.arch}`);
    const asset = release.assets.find((a) => a.name === assetName);
    if (!asset) throw new Error(`Deno asset ${assetName} not found in ${release.tag_name}`);

    let expected = asset.digest?.replace(/^sha256:/i, '') || null;
    if (!expected) {
      try {
        const sidecar = await this.fetchText(`${asset.browser_download_url}.sha256sum`, 20_000);
        const m = sidecar.match(/[a-f0-9]{64}/i);
        if (m) expected = m[0];
      } catch {
        /* optional checksum */
      }
    }

    const work = path.join(this.toolsDir, `deno-install-${process.pid}-${Date.now()}`);
    const zipPath = path.join(work, assetName);
    const extractDir = path.join(work, 'extract');
    this.log.info('Downloading Deno runtime', { version: release.tag_name, asset: assetName });
    try {
      await ensureDir(work);
      await this.downloadFile(asset.browser_download_url, zipPath, { expectedSha256: expected, timeoutMs: 10 * 60_000, label: 'deno' });
      await this._extractArchive(zipPath, extractDir, 'zip');
      const files = await listFilesRecursive(extractDir);
      const binName = IS_WIN ? 'deno.exe' : 'deno';
      const bin = files.find((f) => path.basename(f).toLowerCase() === binName);
      if (!bin) throw new Error('deno binary not found in archive');
      const version = await this._validateBinary(bin, ['--version']);
      await atomicReplace(bin, this.managedPath('deno'));
      if (!IS_WIN) await fsp.chmod(this.managedPath('deno'), 0o755).catch(() => {});
      this._whichCache.clear();
      const match = version.match(/deno\s+([\d.]+)/i);
      const ver = match ? match[1] : normalizeVer(release.tag_name);
      this.log.info('Deno installed', { version: ver });
      return ver;
    } finally {
      await removeDir(work).catch(() => {});
    }
  }

  async installFfmpeg() {
    const release = await this.githubRelease('BtbN/FFmpeg-Builds', 'latest');
    const asset = selectFfmpegAsset(release.assets || []);
    if (!asset) throw new Error(`No FFmpeg build asset for ${process.platform}/${process.arch}`);
    const expected = asset.digest?.replace(/^sha256:/i, '') || null;
    const isZip = asset.name.endsWith('.zip');
    const work = path.join(this.toolsDir, `ffmpeg-install-${process.pid}-${Date.now()}`);
    const archivePath = path.join(work, asset.name);
    const extractDir = path.join(work, 'extract');
    this.log.info('Downloading FFmpeg static build', { asset: asset.name, sizeMb: Math.round((asset.size || 0) / 1048576) });
    try {
      await ensureDir(work);
      const dl = await this.downloadFile(asset.browser_download_url, archivePath, {
        expectedSha256: expected,
        timeoutMs: 30 * 60_000,
        label: 'ffmpeg',
      });
      await this._extractArchive(archivePath, extractDir, isZip ? 'zip' : 'tar.xz');
      const files = await listFilesRecursive(extractDir);
      const ffmpegName = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg';
      const ffprobeName = IS_WIN ? 'ffprobe.exe' : 'ffprobe';
      const ffmpegBin = files.find((f) => path.basename(f).toLowerCase() === ffmpegName);
      const ffprobeBin = files.find((f) => path.basename(f).toLowerCase() === ffprobeName);
      if (!ffmpegBin || !ffprobeBin) throw new Error('ffmpeg/ffprobe binaries not found in archive');
      const ffVersionLine = await this._validateBinary(ffmpegBin, ['-version']);
      await this._validateBinary(ffprobeBin, ['-version']);
      await atomicReplace(ffmpegBin, this.managedPath('ffmpeg'));
      await atomicReplace(ffprobeBin, this.managedPath('ffprobe'));
      if (!IS_WIN) {
        await fsp.chmod(this.managedPath('ffmpeg'), 0o755).catch(() => {});
        await fsp.chmod(this.managedPath('ffprobe'), 0o755).catch(() => {});
      }
      this._whichCache.clear();
      const version = ffVersionLine.replace(/^ffmpeg version\s+/i, '').split(' ')[0].slice(0, 40);
      this.state.ffmpegDigest = dl.sha256;
      this.state.ffmpegInstalledAt = Date.now();
      this.log.info('FFmpeg installed', { version });
      return version;
    } finally {
      await removeDir(work).catch(() => {});
    }
  }

  // ---------- bootstrap ----------

  async bootstrap() {
    await ensureDir(this.toolsDir);
    const steps = [];

    if (!(await this._hasBinary(this.resolveYtDlp(), ['--version']))) {
      if (this.mode === 'pip') {
        steps.push({ tool: 'yt-dlp', ok: false, error: 'yt-dlp missing from TOOLS_PIP_VENV' });
      } else {
        try {
          await this.installYtDlp();
          steps.push({ tool: 'yt-dlp', ok: true });
        } catch (err) {
          this.log.error('yt-dlp bootstrap failed', { error: err.message });
          steps.push({ tool: 'yt-dlp', ok: false, error: err.message });
        }
      }
    }

    if (!(await this._hasBinary(this.resolveGalleryDl(), ['--version']))) {
      try {
        await this.ensureGalleryVenv({ install: true });
        steps.push({ tool: 'gallery-dl', ok: true });
      } catch (err) {
        this.log.error('gallery-dl bootstrap failed', { error: err.message });
        steps.push({ tool: 'gallery-dl', ok: false, error: err.message });
      }
    }

    if (
      !(await this._hasBinary(this.resolveFfmpeg(), ['-version'])) ||
      !(await this._hasBinary(this.resolveFfprobe(), ['-version']))
    ) {
      try {
        await this.installFfmpeg();
        steps.push({ tool: 'ffmpeg', ok: true });
      } catch (err) {
        this.log.error('ffmpeg bootstrap failed', { error: err.message });
        steps.push({ tool: 'ffmpeg', ok: false, error: err.message });
      }
    }

    if (!(await this._hasBinary(this.resolveDeno(), ['--version']))) {
      try {
        await this.installDeno();
        steps.push({ tool: 'deno', ok: true });
      } catch (err) {
        this.log.warn('deno bootstrap failed (YouTube may have fewer formats)', { error: err.message });
        steps.push({ tool: 'deno', ok: false, error: err.message });
      }
    }

    await this.refreshVersions();
    return steps;
  }

  // ---------- scheduled / manual updates ----------

  async tick() {
    const now = Date.now();
    const auto = this.settings ? this.settings.get('autoUpdateTools') : true;
    if (!auto) return null;
    const toolDue = now - (this.state.checkedAt || 0) >= this.config.updateIntervalHours * 3600_000;
    const ffmpegDue =
      this.config.autoUpdateFfmpeg && now - (this.state.ffmpegCheckedAt || 0) >= this.config.ffmpegUpdateIntervalHours * 3600_000;
    if (!toolDue && !ffmpegDue) return null;
    return this.checkForUpdates({ ffmpeg: ffmpegDue, notify: true });
  }

  async checkForUpdates({ ffmpeg = false, manual = false, notify = false } = {}) {
    if (this._updating) return this._updating;
    this._updating = this._doCheckUpdates({ ffmpeg, manual });
    try {
      const result = await this._updating;
      if (notify) await this._notifySummary(result).catch(() => {});
      return result;
    } finally {
      this._updating = null;
    }
  }

  async _doCheckUpdates({ ffmpeg = false, manual = false }) {
    const startedAt = Date.now();
    const result = { startedAt, updated: [], errors: [], notes: [], versions: {} };
    await this.refreshVersions();

    // ---- yt-dlp + gallery-dl ----
    if (this.mode === 'pip') {
      try {
        const { before, after } = await this.pipUpdateAll();
        if (before.ytDlp !== after.ytDlp && after.ytDlp) result.updated.push({ tool: 'yt-dlp', from: before.ytDlp, to: after.ytDlp });
        if (before.galleryDl !== after.galleryDl && after.galleryDl) {
          result.updated.push({ tool: 'gallery-dl', from: before.galleryDl, to: after.galleryDl });
        }
        if (result.updated.length === 0) result.notes.push('pip_uptodate');
      } catch (err) {
        result.errors.push({ tool: 'pip', error: err.message });
      }
    } else {
      // yt-dlp via GitHub release
      try {
        const channel = this.settings?.get('ytDlpChannel') || 'stable';
        const repo = channel === 'nightly' ? 'yt-dlp/yt-dlp-nightly-builds' : 'yt-dlp/yt-dlp';
        const release = await this.githubRelease(repo);
        const remote = normalizeVer(release.tag_name);
        const current = this.versions.ytDlp;
        if (!current || compareVersions(remote, current) > 0) {
          const before = current;
          const installed = await this.installYtDlp();
          result.updated.push({ tool: 'yt-dlp', from: before, to: installed });
        }
      } catch (err) {
        result.errors.push({ tool: 'yt-dlp', error: err.message });
      }

      // gallery-dl via PyPI + managed venv
      try {
        const pypi = await this.fetchJson('https://pypi.org/pypi/gallery-dl/json', 20_000);
        const remote = normalizeVer(pypi?.info?.version);
        const current = this.versions.galleryDl;
        if (!current || (remote && compareVersions(remote, current) > 0)) {
          const before = current;
          const installed = await this.updateGalleryDl();
          result.updated.push({ tool: 'gallery-dl', from: before, to: installed || remote });
        }
      } catch (err) {
        result.errors.push({ tool: 'gallery-dl', error: err.message });
      }
    }

    // ---- deno ----
    try {
      const release = await this.githubRelease('denoland/deno');
      const remote = normalizeVer(release.tag_name);
      const current = this.versions.deno;
      if (!current || compareVersions(remote, current) > 0) {
        const before = current;
        const installed = await this.installDeno();
        result.updated.push({ tool: 'deno', from: before, to: installed });
      }
    } catch (err) {
      result.errors.push({ tool: 'deno', error: err.message });
    }

    // ---- ffmpeg (weekly by default) ----
    if (ffmpeg || manual) {
      try {
        const release = await this.githubRelease('BtbN/FFmpeg-Builds', 'latest');
        const asset = selectFfmpegAsset(release.assets || []);
        if (!asset) throw new Error(`No FFmpeg build asset for ${process.platform}/${process.arch}`);
        const digest = asset.digest?.replace(/^sha256:/i, '') || `${asset.name}:${asset.size}:${asset.updated_at}`;
        const systemFfmpeg = Boolean(whichSync('ffmpeg'));
        const managedFfmpeg = fs.existsSync(this.managedPath('ffmpeg'));
        if (this.state.ffmpegDigest === digest && (managedFfmpeg || systemFfmpeg)) {
          // already up to date
        } else if (!managedFfmpeg && systemFfmpeg && !this.state.ffmpegDigest && !manual) {
          // Baseline: keep the system ffmpeg for now, update when upstream build changes next time.
          this.state.ffmpegDigest = digest;
          result.notes.push('ffmpeg_baseline');
        } else if (!manual && !managedFfmpeg && systemFfmpeg && this.state.ffmpegDigest === digest) {
          // nothing
        } else {
          const before = this.versions.ffmpeg;
          const installed = await this.installFfmpeg();
          result.updated.push({ tool: 'ffmpeg', from: before, to: installed });
        }
        this.state.ffmpegCheckedAt = Date.now();
      } catch (err) {
        result.errors.push({ tool: 'ffmpeg', error: err.message });
        this.state.ffmpegCheckedAt = Date.now();
      }
    }

    this.state.checkedAt = Date.now();
    this.state.lastUpdateSummary = result;
    await this.refreshVersions();
    result.versions = { ...this.versions };
    await this._saveState();
    if (result.updated.length > 0 || result.errors.length > 0) {
      this.log.info('Tools update check finished', {
        updated: result.updated,
        errors: result.errors,
      });
    }
    return result;
  }

  async _notifySummary(result) {
    if (!this.notifier) return;
    if (!result || (result.updated.length === 0 && result.errors.length === 0)) return;
    const noteKey = (note) =>
      note === 'ffmpeg_baseline' ? 'tools.note.ffmpeg_baseline' : note === 'pip_uptodate' ? 'tools.note.pip_uptodate' : null;
    const build =
      typeof this.notifier.sendLocalized === 'function'
        ? (lang) => {
            const lines = [t(lang, 'admin.notify.tools_update_title')];
            for (const u of result.updated) {
              lines.push(t(lang, 'admin.notify.tools_update_item', { tool: u.tool, from: u.from || '—', to: u.to || '—' }));
            }
            for (const e of result.errors) {
              lines.push(t(lang, 'admin.notify.tools_update_error', { tool: e.tool, error: String(e.error).slice(0, 200) }));
            }
            for (const n of result.notes || []) {
              const key = noteKey(n);
              lines.push(key ? t(lang, key) : n);
            }
            return lines.join('\n');
          }
        : null;
    if (build) await this.notifier.sendLocalized(build);
  }

  getStatus() {
    return {
      mode: this.mode,
      toolsDir: this.toolsDir,
      versions: { ...this.versions },
      state: { ...this.state },
      paths: {
        ytDlp: this.resolveYtDlp(),
        galleryDl: this.resolveGalleryDl(),
        ffmpeg: this.resolveFfmpeg(),
        ffprobe: this.resolveFfprobe(),
        deno: this.resolveDeno(),
      },
      aria2c: this.hasAria2c(),
    };
  }
}
