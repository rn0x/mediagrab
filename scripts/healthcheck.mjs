import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const heartbeatFile = path.join(dataDir, 'heartbeat');
const maxAgeMs = Number(process.env.HEARTBEAT_MAX_AGE_MS || 120_000);

try {
  const stat = fs.statSync(heartbeatFile);
  const age = Date.now() - stat.mtimeMs;
  if (age <= maxAgeMs) {
    process.exit(0);
  }
  console.error(`heartbeat is stale (${Math.round(age / 1000)}s old)`);
  process.exit(1);
} catch (err) {
  console.error(`heartbeat missing: ${err.message}`);
  process.exit(1);
}
