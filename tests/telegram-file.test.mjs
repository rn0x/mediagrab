import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import http from 'node:http';
import { downloadTelegramFile } from '../src/bot/telegram-file.mjs';

test('reads cookie documents from a mounted local Bot API absolute path', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'gn-tgf-'));
  const file = path.join(tmp, 'doc.txt');
  await fsp.writeFile(file, 'cookie-content');
  const buf = await downloadTelegramFile({
    fileId: 'FILE1',
    filePath: file,
    config: { botToken: 'T', telegramApiRoot: 'http://telegram-bot-api:8081' },
    fetchImpl: async () => {
      throw new Error('network should not be used when the local path exists');
    },
  });
  assert.equal(buf.toString('utf8'), 'cookie-content');
  await fsp.rm(tmp, { recursive: true, force: true });
});

test('rejects local files larger than maxBytes with TOO_LARGE', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'gn-tgf-'));
  const file = path.join(tmp, 'big.txt');
  await fsp.writeFile(file, 'x'.repeat(64));
  await assert.rejects(
    downloadTelegramFile({ fileId: 'F', filePath: file, config: { botToken: 'T' }, maxBytes: 10 }),
    (err) => err.code === 'TOO_LARGE',
  );
  await fsp.rm(tmp, { recursive: true, force: true });
});

test('downloads relative file_path over the configured API root', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/file/botTOKEN/documents/file_1.txt') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '5' });
      res.end('hello');
    } else {
      res.writeHead(404);
      res.end('nope');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const buf = await downloadTelegramFile({
      fileId: 'F',
      filePath: 'documents/file_1.txt',
      config: { botToken: 'TOKEN', telegramApiRoot: `http://127.0.0.1:${port}` },
      fetchImpl: fetch,
    });
    assert.equal(buf.toString('utf8'), 'hello');
  } finally {
    server.close();
  }
});

test('falls back to cloud getFile when the local Bot API path is not mounted', async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/getFile?file_id=')) {
      return { ok: true, json: async () => ({ ok: true, result: { file_path: 'documents/cloud.txt', file_size: 5 } }) };
    }
    if (String(url).endsWith('/file/botTOKEN/documents/cloud.txt')) {
      return {
        ok: true,
        headers: { get: () => '5' },
        arrayBuffer: async () => new TextEncoder().encode('cloud').buffer,
      };
    }
    return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({ ok: false }) };
  };
  const buf = await downloadTelegramFile({
    fileId: 'CLOUD_FILE',
    filePath: '/var/lib/telegram-bot-api/TOKEN/documents/cloud.txt',
    config: { botToken: 'TOKEN', telegramApiRoot: 'http://telegram-bot-api:8081' },
    fetchImpl: fakeFetch,
  });
  assert.equal(buf.toString('utf8'), 'cloud');
  assert.ok(calls.some((u) => u.includes('https://api.telegram.org/botTOKEN/getFile?file_id=CLOUD_FILE')));
  assert.ok(calls.some((u) => u === 'https://api.telegram.org/file/botTOKEN/documents/cloud.txt'));
});

test('returns UNAVAILABLE when every source fails', async () => {
  const fakeFetch = async () => ({ ok: false, status: 404, headers: { get: () => null }, json: async () => ({ ok: false }) });
  await assert.rejects(
    downloadTelegramFile({
      fileId: 'MISSING',
      filePath: '/var/lib/telegram-bot-api/x/documents/missing.txt',
      config: { botToken: 'TOKEN', telegramApiRoot: 'http://telegram-bot-api:8081' },
      fetchImpl: fakeFetch,
    }),
    (err) => err.code === 'UNAVAILABLE',
  );
});
