const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.DB_FILE = path.join(os.tmpdir(), `tele_folders_test_${Date.now()}.sqlite`);
process.env.APP_KEY = 'base64:folders-test-key-32-bytes-long-00=';

const telegramService = require('../services/telegramService');
const { safeEncryptId } = require('../utils/crypto');
const { encodeFolderCaption, decodeFolderCaption } = require('../utils/folderPaths');

const mockChannels = new Map();
let nextChan = 5000;
let nextMsg = 100;

telegramService.createPrivateChannel = async (name) => {
  const ch = { channel_id: `-100${nextChan++}`, access_hash: '555', title: name };
  mockChannels.set(ch.channel_id, []);
  return ch;
};

telegramService.updateChannelName = async () => true;

telegramService.uploadFileToChannel = async (channelId, _hash, _filePath, fileName, _cb, folderPath = '') => {
  const id = nextMsg++;
  const arr = mockChannels.get(channelId) || [];
  arr.push({
    raw_id: id,
    file_name: fileName,
    caption: encodeFolderCaption(folderPath),
    mime_type: 'text/plain',
    type: 'document',
    size: 128,
    date: Math.floor(Date.now() / 1000),
  });
  mockChannels.set(channelId, arr);
  return { id };
};

telegramService.updateMessageCaption = async (channelId, _hash, msgId, folderPath = '') => {
  const arr = mockChannels.get(channelId) || [];
  const item = arr.find((m) => m.raw_id === Number(msgId));
  if (!item) throw new Error(`Message ${msgId} not found`);
  item.caption = encodeFolderCaption(folderPath);
  return true;
};

telegramService.getChannelFiles = async (channelId, _hash, bucketId) => {
  const files = (mockChannels.get(channelId) || []).map((m) => ({
    msg_id: safeEncryptId(m.raw_id, bucketId),
    date: m.date,
    type: m.type,
    file_name: m.file_name,
    folder_path: decodeFolderCaption(m.caption),
    mime_type: m.mime_type,
    size: m.size,
    thumbnail: `/t/${bucketId}/${safeEncryptId(m.raw_id, bucketId)}`,
    stream_url: `/s/${bucketId}/${safeEncryptId(m.raw_id, bucketId)}`,
  }));
  return {
    files,
    pagination: { currentPage: 1, perPage: files.length || 15, totalFiles: files.length, totalPages: 1 },
    totalStorage: 1,
  };
};

telegramService.deleteMessages = async (channelId, _hash, ids) => {
  mockChannels.set(channelId, (mockChannels.get(channelId) || []).filter((m) => !ids.includes(m.raw_id)));
};

const app = require('../app');
const db = require('../config/db');

function reqRaw(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function reqJson(port, method, reqPath, body, token) {
  const data = body ? JSON.stringify(body) : null;
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (data) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(data);
  }
  const r = await reqRaw(port, method, reqPath, headers, data);
  return { status: r.status, body: r.raw ? JSON.parse(r.raw) : {} };
}

(async () => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();

  try {
    // 1. Register user and create a Drive
    const reg = await reqJson(port, 'POST', '/api/register', { name: 'FolderUser', email: 'folders@test.local', password: 'password123' });
    const tok = reg.body.data.token;

    const drv = await reqJson(port, 'POST', '/api/bucket/create', { name: 'MyDrive' }, tok);
    assert.strictEqual(drv.status, 200);
    const bucketId = drv.body.data.id;
    const channelId = drv.body.data.channel_id;

    // 2. Create deeply nested folder: Work > 2026 > Invoices
    const mk = await reqJson(port, 'POST', `/api/bucket/${bucketId}/folder`, { path: 'Work/2026/Invoices' }, tok);
    assert.strictEqual(mk.status, 200);
    assert.strictEqual(mk.body.folder.path, 'Work/2026/Invoices');

    // Verify minimal DB: 3 rows in folders (Work, Work/2026, Work/2026/Invoices), zero file rows anywhere
    const folderRows = db.prepare('SELECT path FROM folders WHERE bucket_id = ? ORDER BY path').all(bucketId);
    assert.deepStrictEqual(folderRows.map((r) => r.path), ['Work', 'Work/2026', 'Work/2026/Invoices']);

    // 3. Seed files via uploadFileToChannel (simulating sync & queued uploads) in root and nested folder
    await telegramService.uploadFileToChannel(channelId, '555', '', 'readme.txt', null, '');
    await telegramService.uploadFileToChannel(channelId, '555', '', 'jan.pdf', null, 'Work/2026/Invoices');

    // 4. Chunk upload init preserves nested folder_path from relative filename
    const initRes = await reqJson(
      port,
      'POST',
      '/api/upload/init',
      { bucket_id: bucketId, folder_path: 'Work', file_name: '2026/Reports/q1.csv', file_size: 20, total_chunks: 1 },
      tok
    );
    assert.strictEqual(initRes.status, 200);
    const qRow = db.prepare('SELECT file_name, folder_path FROM upload_queues WHERE upload_id = ?').get(initRes.body.data.upload_id);
    assert.strictEqual(qRow.file_name, 'q1.csv');
    assert.strictEqual(qRow.folder_path, 'Work/2026/Reports');

    // 5. Browse root -> sees Work folder + readme.txt (NOT jan.pdf)
    const rootView = await reqJson(port, 'GET', `/api/bucket/display/${bucketId}?path=`, null, tok);
    assert.strictEqual(rootView.status, 200);
    assert.deepStrictEqual(rootView.body.folders.map((f) => f.name), ['Work']);
    assert.deepStrictEqual(rootView.body.data.map((f) => f.file_name), ['readme.txt']);

    // Browse Work/2026 -> sees Invoices & Reports
    const midView = await reqJson(port, 'GET', `/api/bucket/display/${bucketId}?path=Work/2026`, null, tok);
    assert.deepStrictEqual(midView.body.folders.map((f) => f.name), ['Invoices', 'Reports']);
    assert.deepStrictEqual(midView.body.breadcrumbs.map((b) => b.name), ['Work', '2026']);

    // Browse Work/2026/Invoices -> sees jan.pdf
    const leafView = await reqJson(port, 'GET', `/api/bucket/display/${bucketId}?path=Work/2026/Invoices`, null, tok);
    assert.deepStrictEqual(leafView.body.data.map((f) => f.file_name), ['jan.pdf']);
    const janMsgId = leafView.body.data[0].msg_id;

    // 6. Move jan.pdf to Archive/Old (caption updated, zero file DB rows)
    const mvFile = await reqJson(port, 'POST', `/api/bucket/${bucketId}/move`, { type: 'file', msg_id: janMsgId, target_path: 'Archive/Old' }, tok);
    assert.strictEqual(mvFile.status, 200);
    const archView = await reqJson(port, 'GET', `/api/bucket/display/${bucketId}?path=Archive/Old`, null, tok);
    assert.deepStrictEqual(archView.body.data.map((f) => f.file_name), ['jan.pdf']);

    // 7. Rename folder Work/2026 -> Work/2025 (updates nested Reports + queued upload folder_path)
    const mvFolder = await reqJson(port, 'POST', `/api/bucket/${bucketId}/move`, { type: 'folder', source_path: 'Work/2026', target_path: 'Work/2025' }, tok);
    assert.strictEqual(mvFolder.status, 200);
    const renamedView = await reqJson(port, 'GET', `/api/bucket/display/${bucketId}?path=Work/2025`, null, tok);
    assert.deepStrictEqual(renamedView.body.folders.map((f) => f.name), ['Invoices', 'Reports']);
    const qAfter = db.prepare('SELECT folder_path FROM upload_queues WHERE upload_id = ?').get(initRes.body.data.upload_id);
    assert.strictEqual(qAfter.folder_path, 'Work/2025/Reports');

    // 8. Delete folder Work/2025 -> removes folder & subfolder rows + cancels queued upload
    const delFolder = await reqJson(port, 'POST', `/api/bucket/${bucketId}/delete-folder`, { path: 'Work/2025' }, tok);
    assert.strictEqual(delFolder.status, 200);
    const workAfter = await reqJson(port, 'GET', `/api/bucket/display/${bucketId}?path=Work`, null, tok);
    assert.strictEqual(workAfter.body.folders.length, 0);

    // 9. WebDAV nested folders (MKCOL, PROPFIND, MOVE, DELETE)
    const basic = 'Basic ' + Buffer.from('folders@test.local:password123').toString('base64');
    const davMk = await reqRaw(port, 'MKCOL', '/webdav/MyDrive/Docs/2026', { Authorization: basic });
    assert.strictEqual(davMk.status, 201);

    const davProp = await reqRaw(port, 'PROPFIND', '/webdav/MyDrive/Docs/', { Authorization: basic, Depth: '1' });
    assert.strictEqual(davProp.status, 207);
    assert.ok(davProp.raw.includes('/webdav/MyDrive/Docs/2026/'));

    const davMv = await reqRaw(port, 'MOVE', '/webdav/MyDrive/Archive/Old/jan.pdf', {
      Authorization: basic,
      Destination: `http://127.0.0.1:${port}/webdav/MyDrive/Docs/2026/jan.pdf`,
    });
    assert.strictEqual(davMv.status, 201);

    const docsView = await reqJson(port, 'GET', `/api/bucket/display/${bucketId}?path=Docs/2026`, null, tok);
    assert.deepStrictEqual(docsView.body.data.map((f) => f.file_name), ['jan.pdf']);

    const davDel = await reqRaw(port, 'DELETE', '/webdav/MyDrive/Docs', { Authorization: basic });
    assert.strictEqual(davDel.status, 204);
    const docsAfter = await reqJson(port, 'GET', `/api/bucket/display/${bucketId}?path=Docs/2026`, null, tok);
    assert.strictEqual(docsAfter.body.data.length, 0);

    // 10. Windows Explorer flow: MKCOL /webdav/New Folder -> MOVE /webdav/New Folder -> /webdav/Projects
    const mkNew = await reqRaw(port, 'MKCOL', '/webdav/New%20Folder', { Authorization: basic });
    assert.strictEqual(mkNew.status, 201);
    const mkDup = await reqRaw(port, 'MKCOL', '/webdav/New%20Folder', { Authorization: basic });
    assert.strictEqual(mkDup.status, 405, 'Duplicate drive MKCOL must return 405');

    const renameDrive = await reqRaw(port, 'MOVE', '/webdav/New%20Folder', {
      Authorization: basic,
      Destination: `http://127.0.0.1:${port}/webdav/Projects`,
    });
    assert.strictEqual(renameDrive.status, 201, 'Top-level WebDAV drive rename must succeed');

    const propRoot = await reqRaw(port, 'PROPFIND', '/webdav/', { Authorization: basic, Depth: '1' });
    assert.ok(propRoot.raw.includes('/webdav/Projects/'), 'Renamed drive must appear in WebDAV root');
    assert.ok(!propRoot.raw.includes('/webdav/New%20Folder/'), 'Old drive name must not remain');

    const renamePhotos = await reqRaw(port, 'MOVE', '/webdav/Photos', {
      Authorization: basic,
      Destination: `http://127.0.0.1:${port}/webdav/MyPhotos`,
    });
    assert.strictEqual(renamePhotos.status, 403, 'Protected Photos folder cannot be renamed');

    console.log('✓ All nested OneDrive-style folder, move, delete & WebDAV tests passed!');
  } finally {
    server.close();
    try { db.close(); } catch {}
    for (const suffix of ['', '-wal', '-shm']) {
      try { if (fs.existsSync(process.env.DB_FILE + suffix)) fs.unlinkSync(process.env.DB_FILE + suffix); } catch {}
    }
  }
})();
