const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mime = require('mime-types');
const db = require('../config/db');
const telegramService = require('../services/telegramService');
const { processNextJob } = require('../services/queueService');
const { getAssembledDir, safeMkdirSync } = require('../utils/storagePaths');
const { safeDecryptId, safeEncryptId } = require('../utils/crypto');
const { canAccessBucket } = require('../middleware/AuthMiddleware');
const { splitRelativeFilePath, ensureFolderHierarchy } = require('../utils/folderPaths');

const uploadFile = async (req, res) => {
  if (req.setTimeout) req.setTimeout(30 * 60 * 1000);
  if (res.setTimeout) res.setTimeout(30 * 60 * 1000);

  try {
    const bucketId = req.body.bucket_id || req.params.bucket;
    const userId = req.user.id;

    if (!bucketId) {
      return res.status(422).json({ status: false, message: 'bucket_id is required.' });
    }

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ? AND user_id = ?').get(bucketId, userId);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found or unauthorized.' });
    }

    const files = req.files || (req.file ? [req.file] : []);
    if (files.length === 0) {
      return res.status(422).json({ status: false, message: 'No files provided.' });
    }

    const isAsync =
      req.query.async === '1' ||
      req.query.async === 'true' ||
      req.headers['x-async-upload'] === 'true' ||
      files.some((f) => (f.size || 0) > 25 * 1024 * 1024);

    const isExplicitSync = req.query.sync === '1' || req.query.sync === 'true';
    const baseFolderPath = req.body.folder_path || req.body.folderPath || req.query.folder_path || '';

    const results = [];

    for (const file of files) {
      const { fileName: cleanFileName, folderPath } = splitRelativeFilePath(file.originalname, baseFolderPath);
      if (folderPath) ensureFolderHierarchy(bucket.id, folderPath);

      if (isAsync && !isExplicitSync) {
        // Enqueue large files to background upload queue so the HTTP connection never times out
        try {
          const uploadId = crypto.randomUUID();
          const safeName = cleanFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
          const targetDir = getAssembledDir();
          safeMkdirSync(targetDir);
          const finalPath = path.join(targetDir, `${uploadId}_${safeName}`);
          fs.renameSync(file.path, finalPath);

          db.prepare(
            `INSERT INTO upload_queues (upload_id, bucket_id, channel_id, file_path, file_name, file_size, status, progress, user_id, folder_path, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
          ).run(uploadId, bucket.id, bucket.channel_id, finalPath, cleanFileName, file.size || 0, userId, folderPath);

          processNextJob();

          results.push({
            name: cleanFileName,
            folder_path: folderPath,
            uploaded: true,
            queued: true,
            upload_id: uploadId,
            status_url: `/api/upload/status/${uploadId}`,
            message: 'Queued for Cloud upload in background',
          });
        } catch (err) {
          console.error('File queue error:', err);
          if (fs.existsSync(file.path)) {
            try { fs.unlinkSync(file.path); } catch (_) {}
          }
          results.push({
            name: cleanFileName,
            uploaded: false,
            error: err.message,
          });
        }
      } else {
        // Synchronous upload for small files or explicit sync requests
        try {
          const uploadRes = await telegramService.uploadFileToChannel(
            bucket.channel_id,
            bucket.access_hash,
            file.path,
            cleanFileName,
            undefined,
            folderPath
          );

          results.push({
            name: cleanFileName,
            folder_path: folderPath,
            uploaded: true,
            msg_id: uploadRes ? safeEncryptId(uploadRes.id, bucket.id) : null,
          });
        } catch (err) {
          console.error('File upload to Telegram error:', err);
          results.push({
            name: cleanFileName,
            uploaded: false,
            error: err.message,
          });
        } finally {
          if (fs.existsSync(file.path)) {
            try { fs.unlinkSync(file.path); } catch (_) {}
          }
        }
      }
    }

    const allSuccess = results.every((r) => r.uploaded);
    return res.status(200).json({
      status: allSuccess,
      message: allSuccess ? 'file(s) uploaded successfully' : 'Some files failed to upload',
      data: results,
    });
  } catch (error) {
    console.error('Upload file error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const removeFile = async (req, res) => {
  try {
    const bucketId = req.params.bucket || req.params.bucketId;
    const userId = req.user.id;

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ? AND user_id = ?').get(bucketId, userId);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    const fileIds = Array.isArray(req.body.file_id) ? req.body.file_id : [req.body.file_id];
    if (fileIds.length === 0) {
      return res.status(422).json({ status: false, message: 'file_id is required.' });
    }

    const decryptedMsgIds = [];
    for (const id of fileIds) {
      if (typeof id === 'string' && id.startsWith('queue_')) {
        const qId = parseInt(id.replace('queue_', ''), 10);
        const job = db.prepare('SELECT * FROM upload_queues WHERE id = ?').get(qId);
        if (job) {
          db.prepare("UPDATE upload_queues SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(job.id);
          try { if (fs.existsSync(job.file_path)) fs.unlinkSync(job.file_path); } catch (_) {}
        }
      } else {
        const dId = safeDecryptId(id) || (isFinite(id) ? parseInt(id, 10) : null);
        if (dId && !isNaN(dId) && dId > 0) decryptedMsgIds.push(dId);
      }
    }

    if (decryptedMsgIds.length > 0) {
      await telegramService.deleteMessages(bucket.channel_id, bucket.access_hash, decryptedMsgIds);
    }

    return res.status(200).json({
      status: true,
      message: 'File(s) Deleted Successfully',
    });
  } catch (error) {
    console.error('Remove file error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const streamFile = async (req, res) => {
  if (req.method === 'OPTIONS') {
    return res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, Authorization, Content-Type, Origin, Accept',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Access-Control-Max-Age': '86400',
    }).end();
  }

  try {
    const bucketId = req.params.bucket || req.query.bucket_id || req.body.bucket_id;
    const rawId = req.params.id || req.query.file_id || req.body.file_id;

    if (!bucketId || !rawId) {
      return res.status(422).json({ status: false, message: 'bucket_id and file id are required.' });
    }

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ?').get(bucketId);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    if (!canAccessBucket(req, bucket)) {
      return res.status(403).json({ status: false, message: 'Access denied.' });
    }

    if (typeof rawId === 'string' && rawId.startsWith('queue_')) {
      const qId = parseInt(rawId.replace('queue_', ''), 10);
      const job = db.prepare('SELECT * FROM upload_queues WHERE id = ?').get(qId);
      if (job && fs.existsSync(job.file_path)) {
        const isDownload = req.query.dl === '1' || req.query.download === 'true';
        if (!isDownload && telegramService.isHeicFile(job.file_name)) {
          const prevJpg = telegramService.convertHeicToJpeg(job.file_path, 2048);
          if (prevJpg && fs.existsSync(prevJpg)) {
            const buf = fs.readFileSync(prevJpg);
            try { fs.unlinkSync(prevJpg); } catch (_) {}
            res.setHeader('Content-Type', 'image/jpeg');
            res.setHeader('Content-Length', buf.length);
            res.setHeader('Cache-Control', 'no-cache');
            return res.end(buf);
          }
        }

        const stats = fs.statSync(job.file_path);
        const mimeType = mime.lookup(job.file_name) || 'application/octet-stream';
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Length', stats.size);
        res.setHeader('Accept-Ranges', 'bytes');
        if (isDownload) {
          res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(job.file_name)}"`);
        }
        return fs.createReadStream(job.file_path).pipe(res);
      }
    }

    const msgId = safeDecryptId(rawId, bucket.id) || (isFinite(rawId) ? parseInt(rawId, 10) : null);
    if (!msgId) {
      return res.status(404).json({ status: false, message: 'Invalid file ID.' });
    }

    const isDownload = req.query.dl === '1' || req.query.download === 'true';
    return await telegramService.streamMedia(bucket.channel_id, bucket.access_hash, msgId, req, res, isDownload);
  } catch (error) {
    console.error('Stream file error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
    }
  }
};

const downloadFile = async (req, res) => {
  if (req.method === 'OPTIONS') {
    return res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, Authorization, Content-Type, Origin, Accept',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Access-Control-Max-Age': '86400',
    }).end();
  }

  try {
    const bucketId = req.params.bucket || req.params.bucketId || req.query.bucket_id || req.body.bucket_id;
    const rawId = req.params.id || req.params.fileId || req.query.file_id || req.body.file_id;

    if (!bucketId || !rawId) {
      return res.status(422).json({ status: false, message: 'bucket_id and file_id are required.' });
    }

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ?').get(bucketId);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    if (!canAccessBucket(req, bucket)) {
      return res.status(403).json({ status: false, message: 'Access denied.' });
    }

    if (typeof rawId === 'string' && rawId.startsWith('queue_')) {
      const qId = parseInt(rawId.replace('queue_', ''), 10);
      const job = db.prepare('SELECT * FROM upload_queues WHERE id = ?').get(qId);
      if (job && fs.existsSync(job.file_path)) {
        const stats = fs.statSync(job.file_path);
        const mimeType = mime.lookup(job.file_name) || 'application/octet-stream';
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Length', stats.size);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(job.file_name)}"`);
        return fs.createReadStream(job.file_path).pipe(res);
      }
    }

    const msgId = safeDecryptId(rawId, bucket.id) || (isFinite(rawId) ? parseInt(rawId, 10) : null);
    if (!msgId) {
      return res.status(404).json({ status: false, message: 'Invalid file ID.' });
    }

    return await telegramService.streamMedia(bucket.channel_id, bucket.access_hash, msgId, req, res, true);
  } catch (error) {
    console.error('Download file error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
    }
  }
};

const streamThumbnail = async (req, res) => {
  if (req.method === 'OPTIONS') {
    return res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, Authorization, Content-Type, Origin, Accept',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      'Access-Control-Max-Age': '86400',
    }).end();
  }

  try {
    const bucketId = req.params.bucket || req.query.bucket_id;
    const rawId = req.params.id || req.query.file_id;

    if (!bucketId || !rawId) {
      return res.status(422).json({ status: false, message: 'bucket and id required.' });
    }

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ?').get(bucketId);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    if (!canAccessBucket(req, bucket)) {
      return res.status(403).json({ status: false, message: 'Access denied.' });
    }

    if (typeof rawId === 'string' && rawId.startsWith('queue_')) {
      const qId = parseInt(rawId.replace('queue_', ''), 10);
      const job = db.prepare('SELECT * FROM upload_queues WHERE id = ?').get(qId);
      if (job && fs.existsSync(job.file_path)) {
        if (telegramService.isHeicFile(job.file_name)) {
          const thumbJpg = telegramService.extractHeicThumbnail(job.file_path, 400);
          if (thumbJpg && fs.existsSync(thumbJpg)) {
            const buf = fs.readFileSync(thumbJpg);
            try { fs.unlinkSync(thumbJpg); } catch (_) {}
            res.writeHead(200, {
              'Content-Type': 'image/jpeg',
              'Content-Length': buf.length,
              'Cache-Control': 'no-cache',
              'Access-Control-Allow-Origin': '*',
            });
            return res.end(buf);
          }
        } else if (/\.(jpe?g|png|gif|webp|svg)$/i.test(job.file_name)) {
          const buf = fs.readFileSync(job.file_path);
          res.writeHead(200, {
            'Content-Type': mime.lookup(job.file_name) || 'image/jpeg',
            'Content-Length': buf.length,
            'Cache-Control': 'no-cache',
            'Access-Control-Allow-Origin': '*',
          });
          return res.end(buf);
        } else if (/\.(mov|mp4|m4v|mkv|webm|avi|flv|wmv|ts)$/i.test(job.file_name)) {
          const thumbJpg = telegramService.extractVideoThumbnail(job.file_path);
          if (thumbJpg && fs.existsSync(thumbJpg)) {
            const buf = fs.readFileSync(thumbJpg);
            try { fs.unlinkSync(thumbJpg); } catch (_) {}
            res.writeHead(200, {
              'Content-Type': 'image/jpeg',
              'Content-Length': buf.length,
              'Cache-Control': 'no-cache',
              'Access-Control-Allow-Origin': '*',
            });
            return res.end(buf);
          }
        }
      }
    }

    const msgId = safeDecryptId(rawId, bucket.id) || (isFinite(rawId) ? parseInt(rawId, 10) : null);
    if (!msgId) {
      return res.status(404).json({ status: false, message: 'Invalid thumbnail ID.' });
    }

    return await telegramService.streamThumbnail(bucket.channel_id, bucket.access_hash, msgId, req, res, bucket.id, rawId);
  } catch (error) {
    console.error('Stream thumbnail error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
    }
  }
};

// Shared Bucket Controllers
const showSharedBucket = async (req, res) => {
  try {
    const code = req.params.code;
    const share = db.prepare('SELECT * FROM bucket_shares WHERE code = ?').get(code);

    if (!share) {
      return res.status(404).json({ status: false, message: 'Shared bucket not found.' });
    }

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ?').get(share.bucket_id);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }


    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 15;
    const search = req.query.search ? String(req.query.search).toLowerCase().trim() : '';

    const channelData = await telegramService.getChannelFiles(
      bucket.channel_id,
      bucket.access_hash,
      bucket.id,
      page,
      limit
    );

    let files = channelData.files;
    if (search) {
      files = files.filter((f) => f.file_name && f.file_name.toLowerCase().includes(search));
    }

    return res.status(200).json({
      status: true,
      message: 'Data found',
      data: {
        bucket: {
          id: bucket.id,
          bucketName: bucket.bucketName,
          code: share.code,
        },
        files,
      },
      files,
      totalFiles: channelData.pagination.totalFiles,
      totalStorage: channelData.totalStorage,
      pagination: channelData.pagination,
    });
  } catch (error) {
    console.error('Show shared bucket error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const uploadToSharedBucket = async (req, res) => {
  if (req.setTimeout) req.setTimeout(30 * 60 * 1000);
  if (res.setTimeout) res.setTimeout(30 * 60 * 1000);

  try {
    const code = req.params.code;
    const share = db.prepare('SELECT * FROM bucket_shares WHERE code = ?').get(code);

    if (!share) {
      return res.status(404).json({ status: false, message: 'Shared bucket not found.' });
    }

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ?').get(share.bucket_id);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    if (share.password) {
      const providedPassword = req.body.password || req.headers['x-bucket-password'] || req.query.password;
      if (!providedPassword || providedPassword !== share.password) {
        return res.status(403).json({
          status: false,
          requiresPassword: true,
          message: 'Password is required to upload files to this shared bucket.',
        });
      }
    }

    const files = req.files || (req.file ? [req.file] : []);
    if (files.length === 0) {
      return res.status(422).json({ status: false, message: 'No files uploaded.' });
    }

    const isAsync =
      req.query.async === '1' ||
      req.query.async === 'true' ||
      req.headers['x-async-upload'] === 'true' ||
      files.some((f) => (f.size || 0) > 25 * 1024 * 1024);

    const isExplicitSync = req.query.sync === '1' || req.query.sync === 'true';
    const userId = req.user ? req.user.id : null;
    const results = [];

    for (const file of files) {
      if (isAsync && !isExplicitSync) {
        try {
          const uploadId = crypto.randomUUID();
          const safeName = (file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
          const targetDir = getAssembledDir();
          safeMkdirSync(targetDir);
          const finalPath = path.join(targetDir, `${uploadId}_${safeName}`);
          fs.renameSync(file.path, finalPath);

          db.prepare(
            `INSERT INTO upload_queues (upload_id, bucket_id, channel_id, file_path, file_name, file_size, status, progress, user_id, share_code, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
          ).run(uploadId, bucket.id, bucket.channel_id, finalPath, file.originalname, file.size || 0, userId, share.code);

          processNextJob();

          results.push({
            name: file.originalname,
            uploaded: true,
            queued: true,
            upload_id: uploadId,
            status_url: `/api/upload/status/${uploadId}`,
            message: 'Queued for Cloud upload in background',
          });
        } catch (err) {
          console.error('File queue error:', err);
          if (fs.existsSync(file.path)) {
            try { fs.unlinkSync(file.path); } catch (_) {}
          }
          results.push({
            name: file.originalname,
            uploaded: false,
            error: err.message,
          });
        }
      } else {
        try {
          const uploadRes = await telegramService.uploadFileToChannel(
            bucket.channel_id,
            bucket.access_hash,
            file.path,
            file.originalname
          );

          results.push({
            name: file.originalname,
            uploaded: true,
            msg_id: uploadRes ? safeEncryptId(uploadRes.id, bucket.id) : null,
          });
        } catch (err) {
          console.error('Shared upload error:', err);
          results.push({
            name: file.originalname,
            uploaded: false,
            error: err.message,
          });
        } finally {
          if (fs.existsSync(file.path)) {
            try { fs.unlinkSync(file.path); } catch (_) {}
          }
        }
      }
    }

    return res.status(200).json({
      status: true,
      message: 'File(s) uploaded successfully',
      data: results,
    });
  } catch (error) {
    console.error('Shared upload error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const downloadFromSharedBucket = async (req, res) => {
  try {
    const code = req.params.code;
    const rawId = req.params.fileId || req.query.file_id || req.body.file_id;

    const share = db.prepare('SELECT * FROM bucket_shares WHERE code = ?').get(code);
    if (!share) {
      return res.status(404).json({ status: false, message: 'Shared bucket not found.' });
    }

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ?').get(share.bucket_id);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    const msgId = safeDecryptId(rawId, bucket.id) || (isFinite(rawId) ? parseInt(rawId, 10) : null);
    if (!msgId) {
      return res.status(404).json({ status: false, message: 'Invalid file ID.' });
    }

    return await telegramService.streamMedia(bucket.channel_id, bucket.access_hash, msgId, req, res, true);
  } catch (error) {
    console.error('Download from shared bucket error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
    }
  }
};

module.exports = {
  uploadFile,
  removeFile,
  streamFile,
  downloadFile,
  streamThumbnail,
  showSharedBucket,
  uploadToSharedBucket,
  downloadFromSharedBucket,
};
