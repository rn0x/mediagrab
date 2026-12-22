import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

export async function removeDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function fileSize(target) {
  try {
    const stat = await fsp.stat(target);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

export async function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) total += await fileSize(full);
  }
  return total;
}

export async function listFilesRecursive(dir) {
  const out = [];
  async function walk(current) {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  await walk(dir);
  return out;
}

export async function moveFile(src, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if (err.code === 'EXDEV') {
      await fsp.copyFile(src, dest);
      await fsp.unlink(src);
    } else {
      throw err;
    }
  }
}

/** Replace destPath with tmpPath without leaving destPath missing if the swap fails. */
export async function atomicReplace(tmpPath, destPath) {
  const backup = `${destPath}.old-${process.pid}`;
  await fsp.rm(backup, { force: true }).catch(() => {});
  let hadOld = false;
  try {
    await fsp.rename(destPath, backup);
    hadOld = true;
  } catch {
    /* dest does not exist yet */
  }
  try {
    await fsp.rename(tmpPath, destPath);
  } catch (err) {
    if (hadOld) await fsp.rename(backup, destPath).catch(() => {});
    throw err;
  }
  if (hadOld) await fsp.rm(backup, { force: true }).catch(() => {});
}

export async function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}`;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await atomicReplace(tmp, file);
}

export async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}
