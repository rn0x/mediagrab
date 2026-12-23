import path from 'node:path';
import { config, ensureDataDirs } from '../src/config.mjs';
import { initLogger } from '../src/logger.mjs';
import { openDatabase } from '../src/db/database.mjs';
import { ToolManager } from '../src/tools/manager.mjs';

async function main() {
  ensureDataDirs();
  initLogger({ level: 'error' });
  console.log('MediaGrab - Doctor');
  console.log(`   data dir : ${config.dataDir}`);
  console.log(`   node     : ${process.version}`);

  const db = openDatabase(config.dbFile);
  const users = db.get('SELECT COUNT(*) AS c FROM users')?.c || 0;
  const cache = db.get('SELECT COUNT(*) AS c FROM media_cache')?.c || 0;
  const queued = db.get("SELECT COUNT(*) AS c FROM jobs WHERE status IN ('queued','processing','waiting')")?.c || 0;
  console.log(`   database : ok (users=${users}, cache=${cache}, activeJobs=${queued})`);
  db.close();

  const tools = new ToolManager({ config });
  await tools.init();
  await tools.refreshVersions();
  const status = tools.getStatus();
  console.log(`   tools dir: ${status.toolsDir} (update mode: ${status.mode})`);
  console.log(`   yt-dlp   : ${status.versions.ytDlp || 'MISSING'}  -> ${status.paths.ytDlp}`);
  console.log(`   gallery  : ${status.versions.galleryDl || 'MISSING'}  -> ${status.paths.galleryDl}`);
  console.log(`   ffmpeg   : ${status.versions.ffmpeg || 'MISSING'}  -> ${status.paths.ffmpeg}`);
  console.log(`   ffprobe  : ${status.versions.ffprobe || 'MISSING'}  -> ${status.paths.ffprobe}`);
  console.log(`   deno     : ${status.versions.deno || 'MISSING'}  -> ${status.paths.deno}`);
  console.log(`   aria2c   : ${status.aria2c ? 'available' : 'not installed (optional)'}`);
  console.log(`   cookies  : ${config.cookiesDir}`);

  if (!config.botToken) console.log('   [!] BOT_TOKEN is not set');
  if (config.adminIds.length === 0) console.log('   [!] ADMIN_IDS is not set');

  const required = ['ytDlp', 'ffmpeg'];
  const missing = required.filter((k) => !status.versions[k]);
  if (missing.length > 0) {
    console.error(`\n[x] Missing required tools: ${missing.join(', ')}. Start the bot once (npm start) so it can bootstrap them, or install them manually.`);
    process.exit(1);
  }
  if (!status.versions.galleryDl) console.log('\n[!] gallery-dl is missing (albums / multiple images will not work). Run the bot once to install it.');
  if (!status.versions.deno) console.log('\n[!] Deno is missing (YouTube may have limited formats). Run the bot once to install it.');
  console.log('\n[ok] Doctor finished.');
}

main().catch((err) => {
  console.error('Doctor failed:', err?.stack || err?.message || err);
  process.exit(1);
});

void path;
