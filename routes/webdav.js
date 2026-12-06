const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mime = require('mime-types');
const db = require('../config/db');
const telegramService = require('../services/telegramService');
const { getTmpDir, getAssembledDir, safeMkdirSync } = require('../utils/storagePaths');
const { processNextJob } = require('../services/queueService');
const { safeDecryptId } = require('../utils/crypto');
const { getUserPhotosBucket, ensureUserPhotosBucket } = require('../utils/photosBucket');
const {
  normalizeFolderPath,
  ensureFolderHierarchy,
  getDirectChildFolders,
  isKnownFolder,
} = require('../utils/folderPaths');

function escapeXml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseWebdavSegments(rawPath) {
  const rawSegments = String(rawPath || '').split('/').filter(Boolean);
  const segments = rawSegments
    .map((s) => decodeURIComponent(s).trim())
    .filter((s) => s && s !== '.' && s !== '..');
  const bucketName = segments[0] || null;
  const subSegments = segments.slice(1);
  const subPath = subSegments.join('/');
  const parentPath = subSegments.length > 1 ? subSegments.slice(0, -1).join('/') : '';
  const leafName = subSegments.length > 0 ? subSegments[subSegments.length - 1] : null;
  return {
    bucketName,
    subPath,
    parentPath,
    leafName,
    fileName: subPath || null,
  };
}

function parseWebdavPath(req) {
  return parseWebdavSegments(req.path);
}

function encodeWebdavHref(prefix, bucketName, subPath = '', isCollection = false) {
  const parts = [prefix, encodeURIComponent(bucketName)];
  if (subPath) {
    for (const seg of subPath.split('/').filter(Boolean)) {
      parts.push(encodeURIComponent(seg));
    }
  }
  return parts.join('/') + (isCollection ? '/' : '');
}

async function getBucketMergedFiles(bucket) {
  let channelFiles = [];
  try {
    const channelData = await telegramService.getChannelFiles(bucket.channel_id, bucket.access_hash, bucket.id, 1, 1000);
    channelFiles = channelData.files;
  } catch (err) {
    console.error('[WebDAV] Error fetching channel files:', err.message);
  }

  const pendingUploads = db
    .prepare("SELECT * FROM upload_queues WHERE bucket_id = ? AND status IN ('pending', 'processing', 'uploading_to_cloud') ORDER BY id DESC")
    .all(bucket.id);

  const fileMap = new Map();
  for (const f of channelFiles) {
    const fp = normalizeFolderPath(f.folder_path || '');
    const key = `${fp}/${f.file_name}`;
    fileMap.set(key, {
      msg_id: f.msg_id,
      file_name: f.file_name,
      folder_path: fp,
      size: f.size || 0,
      mime_type: f.mime_type || mime.lookup(f.file_name) || 'application/octet-stream',
      date: f.date ? new Date(f.date * 1000).toUTCString() : new Date().toUTCString(),
      pending: null,
    });
  }
  for (const p of pendingUploads) {
    const fp = normalizeFolderPath(p.folder_path || '');
    const key = `${fp}/${p.file_name}`;
    fileMap.set(key, {
      msg_id: `queue_${p.id}`,
      file_name: p.file_name,
      folder_path: fp,
      size: p.file_size || 0,
      mime_type: mime.lookup(p.file_name) || 'application/octet-stream',
      date: new Date(p.created_at || Date.now()).toUTCString(),
      pending: p,
    });
  }

  return Array.from(fileMap.values());
}

async function resolveUserBucket(user, bucketName) {
  if (!bucketName) return null;
  let bucket = db
    .prepare('SELECT * FROM buckets WHERE user_id = ? AND (LOWER(bucketName) = LOWER(?) OR CAST(id AS TEXT) = ?)')
    .get(user.id, bucketName, String(bucketName));

  if (!bucket && bucketName.toLowerCase() === 'photos') {
    try {
      bucket = await ensureUserPhotosBucket(user.id, user.name || user.email);
    } catch (_) {}
  }

  return bucket || null;
}

// HTTP Basic Authentication for WebDAV (Windows Explorer, macOS Finder, Linux GVFS, Mobile WebDAV apps)
function webdavAuth(req, res, next) {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK',
  });

  if (req.method === 'OPTIONS') {
    res.set({
      DAV: '1, 2',
      'MS-Author-Via': 'DAV',
      Allow: 'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK',
      'Accept-Ranges': 'bytes',
    });
    return res.status(200).end();
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader || !/^basic\s+/i.test(authHeader)) {
    res.set('WWW-Authenticate', 'Basic realm="Personal Cloud Drive", charset="UTF-8"');
    return res.status(401).send('Authentication required');
  }

  try {
    const encoded = authHeader.replace(/^basic\s+/i, '').trim();
    const credentials = Buffer.from(encoded, 'base64').toString('utf8');
    const colonIndex = credentials.indexOf(':');
    if (colonIndex === -1) {
      res.set('WWW-Authenticate', 'Basic realm="Personal Cloud Drive", charset="UTF-8"');
      return res.status(401).send('Invalid credentials');
    }

    const email = credentials.slice(0, colonIndex).trim().toLowerCase();
    const password = credentials.slice(colonIndex + 1);

    const user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(email);
    if (!user || user.status === 'suspended') {
      console.warn(`[WebDAV 401] User not found or suspended: "${email}" on ${req.method} ${req.originalUrl}`);
      res.set('WWW-Authenticate', 'Basic realm="Personal Cloud Drive", charset="UTF-8"');
      return res.status(401).send('User not found or suspended');
    }

    const isValid = bcrypt.compareSync(password, user.password);
    if (!isValid) {
      console.warn(`[WebDAV 401] Invalid password for "${email}" on ${req.method} ${req.originalUrl}`);
      res.set('WWW-Authenticate', 'Basic realm="Personal Cloud Drive", charset="UTF-8"');
      return res.status(401).send('Invalid password');
    }

    req.user = user;
    next();
  } catch (err) {
    console.error('[WebDAV] Auth error:', err);
    res.set('WWW-Authenticate', 'Basic realm="Personal Cloud Drive", charset="UTF-8"');
    return res.status(401).send('Auth error');
  }
}

// Apply authentication to all WebDAV requests
router.use(webdavAuth);

// 1. OPTIONS Handler
router.options('*', (req, res) => {
  res.set({
    DAV: '1, 2',
    'MS-Author-Via': 'DAV',
    Allow: 'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK',
    'Accept-Ranges': 'bytes',
  });
  return res.status(200).end();
});

// 2. PROPFIND Handler (Directory & File listing for Windows / Mac / Linux)
router.all('*', async (req, res, next) => {
  if (req.method !== 'PROPFIND') return next();

  try {
    const { bucketName, fileName } = parseWebdavPath(req);
    const depth = req.headers['depth'] !== undefined ? req.headers['depth'] : '1';
    const prefix = req.baseUrl || '/webdav';

    let xmlResponses = '';

    // CASE A: Root Directory /webdav/ -> list all user drives/buckets
    if (!bucketName) {
      xmlResponses += `
  <D:response>
    <D:href>${prefix}/</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>Personal Cloud Drive</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;

      if (depth !== '0') {
        // Ensure the dedicated Photos folder appears in WebDAV alongside user drives
        if (!getUserPhotosBucket(req.user.id)) {
          try {
            await ensureUserPhotosBucket(req.user.id, req.user.name || req.user.email);
          } catch (_) {}
        }
        const buckets = db.prepare('SELECT * FROM buckets WHERE user_id = ? ORDER BY id DESC').all(req.user.id);
        for (const b of buckets) {
          const bHref = `${prefix}/${encodeURIComponent(b.bucketName)}/`;
          xmlResponses += `
  <D:response>
    <D:href>${bHref}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(b.bucketName)}</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>${new Date(b.created_at || Date.now()).toUTCString()}</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
        }
      }
    }
    // CASE B & C: Inside a Bucket /webdav/BucketName/... (nested folders & files)
    else {
      const bucket = await resolveUserBucket(req.user, bucketName);
      if (!bucket) return res.status(404).end();

      const allFiles = await getBucketMergedFiles(bucket);
      const targetSubPath = normalizeFolderPath(fileName || '');

      // Check if path refers to a folder (bucket root when !targetSubPath, or known folder)
      const isDir = !targetSubPath || isKnownFolder(bucket.id, targetSubPath, allFiles);

      if (isDir) {
        const dirHref = encodeWebdavHref(prefix, bucket.bucketName, targetSubPath, true);
        const dirName = targetSubPath ? targetSubPath.split('/').pop() : bucket.bucketName;
        xmlResponses += `
  <D:response>
    <D:href>${dirHref}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(dirName)}</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>${new Date(bucket.created_at || Date.now()).toUTCString()}</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;

        if (depth !== '0') {
          const childFolders = getDirectChildFolders(bucket.id, targetSubPath, allFiles);
          for (const folder of childFolders) {
            const subHref = encodeWebdavHref(prefix, bucket.bucketName, folder.path, true);
            xmlResponses += `
  <D:response>
    <D:href>${subHref}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(folder.name)}</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>${new Date(folder.created_at || bucket.created_at || Date.now()).toUTCString()}</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
          }

          const dirFiles = allFiles.filter((f) => f.folder_path === targetSubPath);
          for (const f of dirFiles) {
            const fHref = encodeWebdavHref(prefix, bucket.bucketName, targetSubPath ? `${targetSubPath}/${f.file_name}` : f.file_name, false);
            xmlResponses += `
  <D:response>
    <D:href>${fHref}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(f.file_name)}</D:displayname>
        <D:getcontentlength>${f.size || 0}</D:getcontentlength>
        <D:getcontenttype>${escapeXml(f.mime_type)}</D:getcontenttype>
        <D:resourcetype/>
        <D:getlastmodified>${f.date}</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
          }
        }
      } else {
        // Specific file inside root or nested subfolder
        const { parentPath, leafName } = parseWebdavPath(req);
        const f = allFiles.find((item) => item.folder_path === parentPath && item.file_name === leafName);
        if (!f) return res.status(404).end();

        const fHref = encodeWebdavHref(prefix, bucket.bucketName, parentPath ? `${parentPath}/${f.file_name}` : f.file_name, false);
        xmlResponses += `
  <D:response>
    <D:href>${fHref}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(f.file_name)}</D:displayname>
        <D:getcontentlength>${f.size || 0}</D:getcontentlength>
        <D:getcontenttype>${escapeXml(f.mime_type)}</D:getcontenttype>
        <D:resourcetype/>
        <D:getlastmodified>${f.date}</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
      }
    }

    const xml = `<?xml version="1.0" encoding="utf-8" ?>
<D:multistatus xmlns:D="DAV:">${xmlResponses}
</D:multistatus>`;

    res.set({
      'Content-Type': 'application/xml; charset="utf-8"',
      DAV: '1, 2',
    });
    return res.status(207).send(xml);
  } catch (error) {
    console.error('[WebDAV] PROPFIND error:', error);
    return res.status(500).end();
  }
});

// 3. GET & HEAD Handler (Stream file or HTML directory index)
router.all('*', async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();

  try {
    const { bucketName, subPath, parentPath, leafName } = parseWebdavPath(req);
    const prefix = req.baseUrl || '/webdav';

    if (!bucketName) {
      if (!getUserPhotosBucket(req.user.id)) {
        try {
          await ensureUserPhotosBucket(req.user.id, req.user.name || req.user.email);
        } catch (_) {}
      }
      const allBuckets = db.prepare('SELECT * FROM buckets WHERE user_id = ? ORDER BY id DESC').all(req.user.id);
      const listHtml = allBuckets
        .map((b) => `<li>📁 <a href="${prefix}/${encodeURIComponent(b.bucketName)}/">${escapeXml(b.bucketName)}</a></li>`)
        .join('\n');

      return res.status(200).send(`
        <!DOCTYPE html>
        <html>
        <head><title>Personal Cloud Drive - WebDAV</title></head>
        <body style="font-family: system-ui, sans-serif; padding: 2rem;">
          <h2>📁 Personal Cloud Drive</h2>
          <p>Connected as: <strong>${escapeXml(req.user.email)}</strong></p>
          <ul>${listHtml}</ul>
        </body>
        </html>
      `);
    }

    const bucket = await resolveUserBucket(req.user, bucketName);
    if (!bucket) return res.status(404).send('Drive not found');

    const allFiles = await getBucketMergedFiles(bucket);
    const normSub = normalizeFolderPath(subPath);
    const isDir = !normSub || isKnownFolder(bucket.id, normSub, allFiles);

    if (isDir) {
      const childFolders = getDirectChildFolders(bucket.id, normSub, allFiles);
      const dirFiles = allFiles.filter((f) => f.folder_path === normSub);
      const folderHtml = childFolders
        .map((fd) => `<li>📁 <a href="${encodeWebdavHref(prefix, bucket.bucketName, fd.path, true)}">${escapeXml(fd.name)}/</a></li>`)
        .join('\n');
      const fileHtml = dirFiles
        .map((f) => `<li>📄 <a href="${encodeWebdavHref(prefix, bucket.bucketName, normSub ? `${normSub}/${f.file_name}` : f.file_name, false)}">${escapeXml(f.file_name)}</a> (${f.size} bytes)</li>`)
        .join('\n');

      return res.status(200).send(`
        <!DOCTYPE html>
        <html>
        <head><title>${escapeXml(bucket.bucketName)} - WebDAV</title></head>
        <body style="font-family: system-ui, sans-serif; padding: 2rem;">
          <h2>📁 ${escapeXml(normSub ? `${bucket.bucketName}/${normSub}` : bucket.bucketName)}</h2>
          <p>Connected as: <strong>${escapeXml(req.user.email)}</strong></p>
          <ul>${folderHtml}${fileHtml}</ul>
        </body>
        </html>
      `);
    }

    // Specific file requested
    const file = allFiles.find((f) => f.folder_path === parentPath && f.file_name === leafName);
    if (!file) return res.status(404).send('File not found');

    if (file.pending && fs.existsSync(file.pending.file_path)) {
      const stats = fs.statSync(file.pending.file_path);
      const fileSize = stats.size;
      const contentType = mime.lookup(file.file_name) || 'application/octet-stream';
      const lastModified = stats.mtime.toUTCString();

      if (req.method === 'HEAD') {
        res.set({
          'Content-Type': contentType,
          'Content-Length': fileSize,
          'Accept-Ranges': 'bytes',
          'Last-Modified': lastModified,
        });
        return res.status(200).end();
      }

      const range = req.headers.range;
      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

        if (start >= fileSize || end >= fileSize || start > end) {
          res.set('Content-Range', `bytes */${fileSize}`);
          return res.status(416).end();
        }

        const chunksize = end - start + 1;
        res.status(206);
        res.set({
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunksize,
          'Content-Type': contentType,
          'Last-Modified': lastModified,
        });
        return fs.createReadStream(file.pending.file_path, { start, end }).pipe(res);
      }

      res.set({
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Last-Modified': lastModified,
      });
      return fs.createReadStream(file.pending.file_path).pipe(res);
    }

    const msgId = safeDecryptId(file.msg_id, bucket.id) || (isFinite(file.msg_id) ? parseInt(file.msg_id, 10) : null);
    if (!msgId) return res.status(404).send('Invalid file ID');

    if (req.method === 'HEAD') {
      res.set({
        'Content-Type': file.mime_type || mime.lookup(file.file_name) || 'application/octet-stream',
        'Content-Length': file.size || 0,
        'Accept-Ranges': 'bytes',
        'Last-Modified': file.date || new Date().toUTCString(),
      });
      return res.status(200).end();
    }

    return await telegramService.streamMedia(bucket.channel_id, bucket.access_hash, msgId, req, res, false);
  } catch (error) {
    console.error('[WebDAV] GET/HEAD error:', error);
    if (!res.headersSent) return res.status(500).end();
  }
});

// 4. PUT Handler (Copy-paste / drag-and-drop file directly into drive or subfolder)
router.all('*', async (req, res, next) => {
  if (req.method !== 'PUT') return next();

  try {
    const { bucketName, parentPath, leafName } = parseWebdavPath(req);
    if (!bucketName || !leafName) {
      return res.status(400).send('Must specify drive and file name for upload');
    }

    const bucket = await resolveUserBucket(req.user, bucketName);
    if (!bucket) {
      return res.status(404).send('Destination drive not found');
    }

    const folderPath = normalizeFolderPath(parentPath);
    if (folderPath) {
      ensureFolderHierarchy(bucket.id, folderPath);
    }

    // Pipe incoming binary stream directly to assembled storage directory
    const uploadId = crypto.randomUUID();
    const safeBaseName = path.basename(leafName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const targetDir = getAssembledDir();
    safeMkdirSync(targetDir);
    const finalPath = path.join(targetDir, `dav_${uploadId}_${safeBaseName}`);

    const writeStream = fs.createWriteStream(finalPath);
    req.pipe(writeStream);

    await new Promise((resolve, reject) => {
      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
      req.on('error', reject);
    });

    const stats = fs.statSync(finalPath);

    // Cancel any previous queued job for same file in same folder of this bucket
    const existingQueue = db.prepare(
      "SELECT * FROM upload_queues WHERE bucket_id = ? AND file_name = ? AND COALESCE(folder_path, '') = ? AND status IN ('pending', 'processing', 'uploading_to_cloud')"
    ).all(bucket.id, leafName, folderPath);
    for (const eq of existingQueue) {
      db.prepare("UPDATE upload_queues SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(eq.id);
      try { if (fs.existsSync(eq.file_path)) fs.unlinkSync(eq.file_path); } catch (_) {}
    }

    db.prepare(
      `INSERT INTO upload_queues (upload_id, bucket_id, channel_id, file_path, file_name, file_size, status, progress, user_id, folder_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run(uploadId, bucket.id, bucket.channel_id, finalPath, leafName, stats.size, req.user.id, folderPath);

    processNextJob();

    const prefix = req.baseUrl || '/webdav';
    res.set({
      Location: encodeWebdavHref(prefix, bucket.bucketName, folderPath ? `${folderPath}/${leafName}` : leafName, false),
      DAV: '1, 2',
    });
    return res.status(201).end();
  } catch (error) {
    console.error('[WebDAV] PUT error:', error);
    return res.status(500).send('Upload to drive failed: ' + error.message);
  }
});

// 5. DELETE Handler (Delete file, nested folder, or drive from OS file explorer)
router.all('*', async (req, res, next) => {
  if (req.method !== 'DELETE') return next();

  try {
    const { bucketName, subPath, parentPath, leafName } = parseWebdavPath(req);
    if (!bucketName) return res.status(400).send('Invalid target');

    const bucket = await resolveUserBucket(req.user, bucketName);
    if (!bucket) return res.status(404).send('Drive not found');

    const normSub = normalizeFolderPath(subPath);

    // Case A: Delete folder or file inside bucket
    if (normSub) {
      const allFiles = await getBucketMergedFiles(bucket);
      const isDir = isKnownFolder(bucket.id, normSub, allFiles);

      if (isDir) {
        db.prepare('DELETE FROM folders WHERE bucket_id = ? AND (path = ? OR path LIKE ?)')
          .run(bucket.id, normSub, `${normSub}/%`);

        const pendingInDir = db
          .prepare("SELECT * FROM upload_queues WHERE bucket_id = ? AND status IN ('pending', 'processing', 'uploading_to_cloud') AND (folder_path = ? OR folder_path LIKE ?)")
          .all(bucket.id, normSub, `${normSub}/%`);
        for (const job of pendingInDir) {
          db.prepare("UPDATE upload_queues SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(job.id);
          try { if (fs.existsSync(job.file_path)) fs.unlinkSync(job.file_path); } catch (_) {}
        }

        const msgIds = [];
        for (const f of allFiles) {
          if (!f.pending && (f.folder_path === normSub || f.folder_path.startsWith(`${normSub}/`))) {
            const msgId = safeDecryptId(f.msg_id, bucket.id) || parseInt(f.msg_id, 10);
            if (msgId) msgIds.push(msgId);
          }
        }
        if (msgIds.length > 0) {
          await telegramService.deleteMessages(bucket.channel_id, bucket.access_hash, msgIds);
        }
        return res.status(204).end();
      }

      // Single file delete
      const pending = db.prepare(
        "SELECT * FROM upload_queues WHERE bucket_id = ? AND file_name = ? AND COALESCE(folder_path, '') = ? AND status IN ('pending', 'processing', 'uploading_to_cloud')"
      ).all(bucket.id, leafName, parentPath);

      for (const job of pending) {
        db.prepare("UPDATE upload_queues SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(job.id);
        try { if (fs.existsSync(job.file_path)) fs.unlinkSync(job.file_path); } catch (_) {}
      }

      const file = allFiles.find((f) => !f.pending && f.folder_path === parentPath && f.file_name === leafName);
      if (file) {
        const msgId = safeDecryptId(file.msg_id, bucket.id) || parseInt(file.msg_id, 10);
        if (msgId) {
          await telegramService.deleteMessages(bucket.channel_id, bucket.access_hash, [msgId]);
        }
      }
      return res.status(204).end();
    }

    // Case B: Delete drive / bucket
    if (bucket.kind === 'photos') {
      return res.status(403).send('Photos folder cannot be deleted');
    }
    try {
      if (bucket.channel_id && bucket.access_hash) {
        await telegramService.deleteChannel(bucket.channel_id, bucket.access_hash);
      }
    } catch (_) {}

    db.prepare('DELETE FROM bucket_shares WHERE bucket_id = ?').run(bucket.id);
    db.prepare('DELETE FROM buckets WHERE id = ?').run(bucket.id);
    db.prepare('UPDATE users SET bucketAllowed = bucketAllowed + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.user.id);

    return res.status(204).end();
  } catch (error) {
    console.error('[WebDAV] DELETE error:', error);
    return res.status(500).send('Delete failed');
  }
});

// 6. MKCOL Handler (Create new drive or nested subfolder from OS file explorer)
router.all('*', async (req, res, next) => {
  if (req.method !== 'MKCOL') return next();

  try {
    const { bucketName, subPath } = parseWebdavPath(req);
    if (!bucketName) {
      return res.status(400).send('Folder name required');
    }

    // Subfolder inside an existing drive
    if (subPath) {
      const bucket = await resolveUserBucket(req.user, bucketName);
      if (!bucket) return res.status(404).send('Drive not found');
      ensureFolderHierarchy(bucket.id, subPath);
      return res.status(201).end();
    }

    const existingDrive = db
      .prepare('SELECT id FROM buckets WHERE user_id = ? AND LOWER(bucketName) = LOWER(?)')
      .get(req.user.id, bucketName);
    if (existingDrive) {
      return res.status(405).send('Drive already exists');
    }

    if (req.user.bucketAllowed < 1) {
      return res.status(507).send('Drive quota exceeded');
    }

    let channelId = null;
    let accessHash = null;

    try {
      const channel = await telegramService.createPrivateChannel(bucketName);
      channelId = channel.channel_id;
      accessHash = channel.access_hash;
    } catch (err) {
      channelId = `-100${Date.now()}`;
      accessHash = '0';
    }

    db.prepare(
      `INSERT INTO buckets (user_id, bucketName, channel_id, access_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run(req.user.id, bucketName, channelId, accessHash);

    db.prepare('UPDATE users SET bucketAllowed = bucketAllowed - 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(req.user.id);

    return res.status(201).end();
  } catch (error) {
    console.error('[WebDAV] MKCOL error:', error);
    return res.status(500).send('Drive creation failed');
  }
});

// 6b. MOVE Handler (Rename or move files and folders in OS file explorer)
router.all('*', async (req, res, next) => {
  if (req.method !== 'MOVE') return next();

  try {
    const src = parseWebdavPath(req);
    const rawDest = req.headers['destination'];
    if (!src.bucketName || !rawDest) return res.status(400).send('Invalid MOVE request');

    let destPathname = String(rawDest);
    try {
      if (/^https?:\/\//i.test(destPathname)) {
        destPathname = new URL(destPathname).pathname;
      }
    } catch (_) {}

    const basePrefix = req.baseUrl || '/webdav';
    if (destPathname.startsWith(basePrefix)) {
      destPathname = destPathname.slice(basePrefix.length);
    }

    const dest = parseWebdavSegments(destPathname);
    if (!dest.bucketName) {
      return res.status(400).send('Invalid MOVE destination');
    }

    // Top-level Drive rename (e.g. Windows "New Folder" -> "Projects")
    if (!src.subPath && !dest.subPath) {
      const bucket = await resolveUserBucket(req.user, src.bucketName);
      if (!bucket) return res.status(404).send('Drive not found');
      if (bucket.kind === 'photos') {
        return res.status(403).send('Photos folder cannot be renamed');
      }

      if (bucket.bucketName.toLowerCase() === dest.bucketName.toLowerCase()) {
        // Case-only rename (or no-op)
        db.prepare('UPDATE buckets SET bucketName = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(dest.bucketName, bucket.id);
      } else {
        const conflict = db
          .prepare('SELECT id FROM buckets WHERE user_id = ? AND LOWER(bucketName) = LOWER(?) AND id != ?')
          .get(req.user.id, dest.bucketName, bucket.id);
        if (conflict) {
          return res.status(412).send('A drive with that name already exists');
        }

        try {
          if (bucket.channel_id && bucket.access_hash) {
            await telegramService.updateChannelName(bucket.channel_id, bucket.access_hash, dest.bucketName);
          }
        } catch (err) {
          console.warn('[WebDAV] Update channel title warning:', err.message);
        }

        db.prepare('UPDATE buckets SET bucketName = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(dest.bucketName, bucket.id);
      }

      res.set('Location', encodeWebdavHref(basePrefix, dest.bucketName, '', true));
      return res.status(201).end();
    }

    if (src.bucketName.toLowerCase() !== dest.bucketName.toLowerCase() || !src.subPath || !dest.subPath) {
      return res.status(403).send('Cross-drive moves are not supported');
    }

    const bucket = await resolveUserBucket(req.user, src.bucketName);
    if (!bucket) return res.status(404).send('Drive not found');

    const allFiles = await getBucketMergedFiles(bucket);
    const srcSub = normalizeFolderPath(src.subPath);
    const destSub = normalizeFolderPath(dest.subPath);

    if (isKnownFolder(bucket.id, srcSub, allFiles)) {
      if (destSub === srcSub || destSub.startsWith(`${srcSub}/`)) {
        return res.status(409).send('Cannot move folder into itself');
      }
      const parentOfDest = destSub.includes('/') ? destSub.slice(0, destSub.lastIndexOf('/')) : '';
      if (parentOfDest) ensureFolderHierarchy(bucket.id, parentOfDest);

      const rows = db
        .prepare('SELECT id, path FROM folders WHERE bucket_id = ? AND (path = ? OR path LIKE ?)')
        .all(bucket.id, srcSub, `${srcSub}/%`);
      const tx = db.transaction(() => {
        if (rows.length === 0) {
          db.prepare('INSERT OR IGNORE INTO folders (bucket_id, path) VALUES (?, ?)').run(bucket.id, destSub);
        } else {
          for (const r of rows) {
            db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(destSub + r.path.slice(srcSub.length), r.id);
          }
        }
        const queued = db
          .prepare('SELECT id, folder_path FROM upload_queues WHERE bucket_id = ? AND (folder_path = ? OR folder_path LIKE ?)')
          .all(bucket.id, srcSub, `${srcSub}/%`);
        for (const q of queued) {
          db.prepare('UPDATE upload_queues SET folder_path = ? WHERE id = ?').run(destSub + q.folder_path.slice(srcSub.length), q.id);
        }
      });
      tx();

      for (const f of allFiles) {
        if (!f.pending && (f.folder_path === srcSub || f.folder_path.startsWith(`${srcSub}/`))) {
          const nextFp = destSub + f.folder_path.slice(srcSub.length);
          const msgId = safeDecryptId(f.msg_id, bucket.id) || parseInt(f.msg_id, 10);
          if (msgId) {
            await telegramService.updateMessageCaption(bucket.channel_id, bucket.access_hash, msgId, nextFp);
          }
        }
      }
      return res.status(201).end();
    }

    // Move single file (supports moving between folders; keeps original filename)
    const f = allFiles.find((item) => item.folder_path === src.parentPath && item.file_name === src.leafName);
    if (!f) return res.status(404).send('Source not found');
    const destFolder = normalizeFolderPath(dest.parentPath);
    if (destFolder) ensureFolderHierarchy(bucket.id, destFolder);

    if (f.pending) {
      db.prepare('UPDATE upload_queues SET folder_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(destFolder, f.pending.id);
    } else {
      const msgId = safeDecryptId(f.msg_id, bucket.id) || parseInt(f.msg_id, 10);
      if (msgId) {
        await telegramService.updateMessageCaption(bucket.channel_id, bucket.access_hash, msgId, destFolder);
      }
    }

    return res.status(201).end();
  } catch (error) {
    console.error('[WebDAV] MOVE error:', error);
    return res.status(500).send('Move failed');
  }
});

// 7. LOCK & UNLOCK Handlers (Required by Microsoft Office & Windows Explorer)
router.all('*', (req, res, next) => {
  if (req.method === 'LOCK') {
    const lockToken = crypto.randomUUID();
    res.set({
      'Content-Type': 'application/xml; charset="utf-8"',
      'Lock-Token': `<urn:uuid:${lockToken}>`,
      DAV: '1, 2',
    });

    const xml = `<?xml version="1.0" encoding="utf-8" ?>
<D:prop xmlns:D="DAV:">
  <D:lockdiscovery>
    <D:activelock>
      <D:locktype><D:write/></D:locktype>
      <D:lockscope><D:exclusive/></D:lockscope>
      <D:depth>0</D:depth>
      <D:owner><D:href>${escapeXml(req.user.email)}</D:href></D:owner>
      <D:timeout>Second-3600</D:timeout>
      <D:locktoken><D:href>urn:uuid:${lockToken}</D:href></D:locktoken>
      <D:lockroot><D:href>${escapeXml(req.originalUrl)}</D:href></D:lockroot>
    </D:activelock>
  </D:lockdiscovery>
</D:prop>`;

    return res.status(200).send(xml);
  }

  if (req.method === 'UNLOCK') {
    return res.status(204).end();
  }

  if (req.method === 'PROPPATCH') {
    res.set('Content-Type', 'application/xml; charset="utf-8"');
    const xml = `<?xml version="1.0" encoding="utf-8" ?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${escapeXml(req.originalUrl)}</D:href>
    <D:propstat>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;
    return res.status(207).send(xml);
  }

  next();
});

module.exports = router;
