const crypto = require('crypto');
const fs = require('fs');
const mime = require('mime-types');
const db = require('../config/db');
const telegramService = require('../services/telegramService');
const { canAccessBucket } = require('../middleware/AuthMiddleware');
const { safeDecryptId } = require('../utils/crypto');
const {
  normalizeFolderPath,
  ensureFolderHierarchy,
  getDirectChildFolders,
  getBreadcrumbs,
} = require('../utils/folderPaths');

function generateShareCode(length = 8) {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
}

const createBucket = async (req, res) => {
  try {
    const bucketName = req.body.name || req.body.bucketName;
    const userId = req.user.id;

    if (!bucketName || !bucketName.trim()) {
      return res.status(422).json({ status: false, message: 'Bucket name is required.' });
    }

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user) {
      return res.status(404).json({ status: false, message: 'User not found.' });
    }

    if (user.bucketAllowed < 1) {
      return res.status(400).json({ status: false, message: 'You have reached your bucket limit.' });
    }

    let channelId = null;
    let accessHash = null;

    try {
      const channel = await telegramService.createPrivateChannel(bucketName.trim());
      channelId = channel.channel_id;
      accessHash = channel.access_hash;
    } catch (err) {
      console.warn('Telegram channel creation warning:', err.message);
      // Fallback virtual channel ID if Telegram is connecting/testing
      channelId = `-100${Date.now()}`;
      accessHash = '0';
    }

    const insertResult = db
      .prepare(
        `INSERT INTO buckets (user_id, bucketName, channel_id, access_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      )
      .run(userId, bucketName.trim(), channelId, accessHash);

    // Decrement bucketAllowed
    db.prepare('UPDATE users SET bucketAllowed = bucketAllowed - 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(userId);

    const newBucket = db.prepare('SELECT * FROM buckets WHERE id = ?').get(insertResult.lastInsertRowid);

    return res.status(200).json({
      status: true,
      message: 'Bucket created successfully',
      data: newBucket,
      bucket: newBucket,
    });
  } catch (error) {
    console.error('Create bucket error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const listBuckets = async (req, res) => {
  try {
    const userId = req.user.id;
    const buckets = db
      .prepare("SELECT id, bucketName, created_at FROM buckets WHERE user_id = ? AND COALESCE(kind, 'drive') = 'drive' ORDER BY id DESC")
      .all(userId);
    const bucketList = buckets.map((b) => {
      const share = db.prepare('SELECT code FROM bucket_shares WHERE bucket_id = ?').get(b.id);
      return {
        id: b.id,
        bucketName: b.bucketName,
        code: share ? share.code : null,
        created_at: b.created_at,
      };
    });
    return res.status(200).json({
      status: true,
      message: 'Buckets retrieved successfully',
      data: bucketList,
      buckets: bucketList,
    });
  } catch (error) {
    console.error('List buckets error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const editBucket = async (req, res) => {
  try {
    const bucketId = req.params.bucket || req.params.bucketId;
    const bucketName = req.body.name || req.body.bucketName;
    const userId = req.user.id;

    if (!bucketName || !bucketName.trim()) {
      return res.status(422).json({ status: false, message: 'Bucket name is required.' });
    }

    const bucket = db
      .prepare("SELECT * FROM buckets WHERE id = ? AND user_id = ? AND COALESCE(kind, 'drive') = 'drive'")
      .get(bucketId, userId);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    try {
      if (bucket.channel_id && bucket.access_hash) {
        await telegramService.updateChannelName(bucket.channel_id, bucket.access_hash, bucketName.trim());
      }
    } catch (err) {
      console.warn('Update channel title warning:', err.message);
    }

    db.prepare('UPDATE buckets SET bucketName = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      bucketName.trim(),
      bucket.id
    );

    const updated = db.prepare('SELECT * FROM buckets WHERE id = ?').get(bucket.id);

    return res.status(200).json({
      status: true,
      message: 'Bucket updated successfully',
      data: updated,
      bucket: updated,
    });
  } catch (error) {
    console.error('Edit bucket error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const deleteBucket = async (req, res) => {
  try {
    const bucketId = req.params.bucket || req.params.bucketId;
    const userId = req.user.id;

    const bucket = db
      .prepare("SELECT * FROM buckets WHERE id = ? AND user_id = ? AND COALESCE(kind, 'drive') = 'drive'")
      .get(bucketId, userId);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    try {
      if (bucket.channel_id && bucket.access_hash) {
        await telegramService.deleteChannel(bucket.channel_id, bucket.access_hash);
      }
    } catch (err) {
      console.warn('Delete channel warning:', err.message);
    }

    // Delete shares & bucket
    db.prepare('DELETE FROM bucket_shares WHERE bucket_id = ?').run(bucket.id);
    db.prepare('DELETE FROM buckets WHERE id = ?').run(bucket.id);

    // Increment bucketAllowed
    db.prepare('UPDATE users SET bucketAllowed = bucketAllowed + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(userId);

    return res.status(200).json({
      status: true,
      message: 'Bucket deleted successfully',
    });
  } catch (error) {
    console.error('Delete bucket error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const shareBucket = async (req, res) => {
  try {
    const { bucket_id, password } = req.body;
    const userId = req.user.id;

    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ? AND user_id = ?').get(bucket_id, userId);
    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    // Check existing share
    let share = db.prepare('SELECT * FROM bucket_shares WHERE bucket_id = ?').get(bucket.id);

    if (share) {
      if (password !== undefined) {
        db.prepare('UPDATE bucket_shares SET password = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(password || null, share.id);
        share = db.prepare('SELECT * FROM bucket_shares WHERE id = ?').get(share.id);
      }
      if (!share.code) {
        let code = generateShareCode();
        while (db.prepare('SELECT id FROM bucket_shares WHERE code = ?').get(code)) {
          code = generateShareCode();
        }
        db.prepare('UPDATE bucket_shares SET code = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(code, share.id);
        share = db.prepare('SELECT * FROM bucket_shares WHERE id = ?').get(share.id);
      }
    } else {
      let code = generateShareCode();
      while (db.prepare('SELECT id FROM bucket_shares WHERE code = ?').get(code)) {
        code = generateShareCode();
      }

      const resInsert = db
        .prepare(
          `INSERT INTO bucket_shares (bucket_id, password, code, created_at, updated_at)
           VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        )
        .run(bucket.id, password || null, code);

      share = db.prepare('SELECT * FROM bucket_shares WHERE id = ?').get(resInsert.lastInsertRowid);
    }

    return res.status(200).json({
      status: true,
      success: true,
      message: 'Bucket shared successfully',
      data: {
        ...share,
        code: share.code,
      },
      code: share.code,
    });
  } catch (error) {
    console.error('Share bucket error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const endShare = async (req, res) => {
  try {
    const code = req.params.code;
    const userId = req.user.id;

    const share = db
      .prepare(
        `SELECT s.* FROM bucket_shares s
         JOIN buckets b ON b.id = s.bucket_id
         WHERE s.code = ? AND b.user_id = ?`
      )
      .get(code, userId);

    if (!share) {
      return res.status(404).json({ status: false, message: 'Share link not found or access denied.' });
    }

    db.prepare('DELETE FROM bucket_shares WHERE id = ?').run(share.id);

    return res.status(200).json({
      status: true,
      message: 'Bucket sharing ended successfully',
    });
  } catch (error) {
    console.error('End share error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const displayBucket = async (req, res) => {
  try {
    const bucketId = req.params.bucket || req.params.bucketId;
    const bucket = db.prepare('SELECT * FROM buckets WHERE id = ?').get(bucketId);

    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    if (!canAccessBucket(req, bucket)) {
      return res.status(403).json({ status: false, message: 'Access denied to bucket.' });
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 50));
    const search = req.query.search ? String(req.query.search).toLowerCase().trim() : '';
    const hasPathParam = req.query.path !== undefined;
    const currentPath = normalizeFolderPath(req.query.path || '');

    const hasFoldersInDb = Boolean(
      db.prepare('SELECT 1 FROM folders WHERE bucket_id = ? LIMIT 1').get(bucket.id)
    );
    const fetchLimit = hasPathParam || hasFoldersInDb || search ? 500 : limit;
    const fetchPage = hasPathParam || hasFoldersInDb || search ? 1 : page;

    const channelData = await telegramService.getChannelFiles(
      bucket.channel_id,
      bucket.access_hash,
      bucket.id,
      fetchPage,
      fetchLimit
    );

    let allFiles = channelData.files;

    const activeJobs = db.prepare(
      "SELECT * FROM upload_queues WHERE bucket_id = ? AND status IN ('pending', 'processing', 'uploading_to_cloud') ORDER BY id DESC"
    ).all(bucket.id);

    if (activeJobs.length > 0) {
      const queuedFiles = activeJobs.map((job) => ({
        msg_id: `queue_${job.id}`,
        file_name: job.file_name,
        folder_path: normalizeFolderPath(job.folder_path || ''),
        size: job.file_size,
        date: Math.floor(new Date(job.created_at || Date.now()).getTime() / 1000),
        mime_type: mime.lookup(job.file_name) || 'application/octet-stream',
        is_queued: true,
        queue_status: job.status,
        queue_progress: job.progress || 0,
        thumbnail: `/t/${bucket.id}/queue_${job.id}`,
        stream_url: `/s/${bucket.id}/queue_${job.id}`,
      }));

      const existingKeys = new Set(allFiles.map((f) => `${normalizeFolderPath(f.folder_path)}/${f.file_name}`));
      const newQueued = queuedFiles.filter(
        (q) => !existingKeys.has(`${q.folder_path}/${q.file_name}`)
      );
      allFiles = [...newQueued, ...allFiles];
    }

    const folders = search ? [] : getDirectChildFolders(bucket.id, currentPath, allFiles);

    let filteredFiles = allFiles;
    if (search) {
      filteredFiles = allFiles.filter(
        (f) =>
          (f.file_name && f.file_name.toLowerCase().includes(search)) ||
          (f.folder_path && f.folder_path.toLowerCase().includes(search))
      );
    } else if (hasPathParam || hasFoldersInDb) {
      filteredFiles = allFiles.filter(
        (f) => normalizeFolderPath(f.folder_path) === currentPath
      );
    }

    let pagedFiles = filteredFiles;
    let pagination = channelData.pagination;
    if (hasPathParam || hasFoldersInDb || search) {
      const totalFiles = filteredFiles.length;
      const totalPages = Math.max(1, Math.ceil(totalFiles / limit));
      const start = (page - 1) * limit;
      pagedFiles = filteredFiles.slice(start, start + limit);
      pagination = { currentPage: page, perPage: limit, totalFiles, totalPages };
    }

    return res.status(200).json({
      status: true,
      data: pagedFiles,
      folders,
      currentPath,
      breadcrumbs: getBreadcrumbs(currentPath),
      pagination,
      totalStorage: channelData.totalStorage,
    });
  } catch (error) {
    console.error('Display bucket error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const createFolder = (req, res) => {
  try {
    const bucketId = req.params.bucket || req.params.bucketId;
    const userId = req.user.id;
    const bucket = db
      .prepare("SELECT * FROM buckets WHERE id = ? AND user_id = ? AND COALESCE(kind, 'drive') = 'drive'")
      .get(bucketId, userId);

    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    const rawName = req.body.name ? String(req.body.name).trim() : '';
    const parentPath = normalizeFolderPath(req.body.parent_path || req.body.parentPath || '');
    const rawPath = req.body.path ? String(req.body.path).trim() : '';

    if (!rawPath && (!rawName || rawName.includes('/'))) {
      return res.status(422).json({
        status: false,
        message: rawName.includes('/') ? 'Folder name cannot contain "/".' : 'Folder name is required.',
      });
    }

    const fullPath = normalizeFolderPath(rawPath || (parentPath ? `${parentPath}/${rawName}` : rawName));
    if (!fullPath) {
      return res.status(422).json({ status: false, message: 'Invalid folder path.' });
    }

    ensureFolderHierarchy(bucket.id, fullPath);
    const name = fullPath.split('/').pop();

    return res.status(200).json({
      status: true,
      message: 'Folder created successfully',
      folder: { name, path: fullPath },
    });
  } catch (error) {
    console.error('Create folder error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const moveItem = async (req, res) => {
  try {
    const bucketId = req.params.bucket || req.params.bucketId;
    const userId = req.user.id;
    const bucket = db
      .prepare("SELECT * FROM buckets WHERE id = ? AND user_id = ? AND COALESCE(kind, 'drive') = 'drive'")
      .get(bucketId, userId);

    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    const type = String(req.body.type || 'file').toLowerCase();
    const targetPath = normalizeFolderPath(req.body.target_path ?? req.body.targetPath ?? '');

    if (type === 'file') {
      const ids = Array.isArray(req.body.file_ids)
        ? req.body.file_ids
        : [req.body.msg_id || req.body.file_id].filter(Boolean);

      if (ids.length === 0) {
        return res.status(422).json({ status: false, message: 'file_id or file_ids required.' });
      }

      if (targetPath) {
        ensureFolderHierarchy(bucket.id, targetPath);
      }

      for (const rawId of ids) {
        const strId = String(rawId);
        if (strId.startsWith('queue_')) {
          const qId = parseInt(strId.replace('queue_', ''), 10);
          db.prepare('UPDATE upload_queues SET folder_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND bucket_id = ?')
            .run(targetPath, qId, bucket.id);
        } else {
          const msgId = safeDecryptId(strId, bucket.id) || (isFinite(strId) ? parseInt(strId, 10) : null);
          if (msgId) {
            await telegramService.updateMessageCaption(bucket.channel_id, bucket.access_hash, msgId, targetPath);
          }
        }
      }

      return res.status(200).json({
        status: true,
        message: 'File(s) moved successfully',
        targetPath,
      });
    }

    if (type === 'folder') {
      const sourcePath = normalizeFolderPath(req.body.source_path || req.body.sourcePath || '');
      if (!sourcePath) {
        return res.status(422).json({ status: false, message: 'source_path is required.' });
      }
      if (!targetPath) {
        return res.status(422).json({ status: false, message: 'target_path is required.' });
      }
      if (targetPath === sourcePath || targetPath.startsWith(`${sourcePath}/`)) {
        return res.status(422).json({ status: false, message: 'Cannot move a folder into itself.' });
      }

      const parentOfTarget = targetPath.includes('/') ? targetPath.slice(0, targetPath.lastIndexOf('/')) : '';
      if (parentOfTarget) {
        ensureFolderHierarchy(bucket.id, parentOfTarget);
      }

      // Rewrite folders table entries
      const rows = db
        .prepare("SELECT id, path FROM folders WHERE bucket_id = ? AND (path = ? OR path LIKE ?)")
        .all(bucket.id, sourcePath, `${sourcePath}/%`);

      const updateFolder = db.prepare('UPDATE folders SET path = ? WHERE id = ?');
      const tx = db.transaction(() => {
        if (rows.length === 0) {
          db.prepare('INSERT OR IGNORE INTO folders (bucket_id, path) VALUES (?, ?)').run(bucket.id, targetPath);
        } else {
          for (const r of rows) {
            const nextPath = targetPath + r.path.slice(sourcePath.length);
            updateFolder.run(nextPath, r.id);
          }
        }
        // Rewrite queued uploads inside moved folder
        const queued = db
          .prepare("SELECT id, folder_path FROM upload_queues WHERE bucket_id = ? AND (folder_path = ? OR folder_path LIKE ?)")
          .all(bucket.id, sourcePath, `${sourcePath}/%`);
        for (const q of queued) {
          const nextFp = targetPath + q.folder_path.slice(sourcePath.length);
          db.prepare('UPDATE upload_queues SET folder_path = ? WHERE id = ?').run(nextFp, q.id);
        }
      });
      tx();

      // Rewrite cloud captions for existing files inside the folder
      const channelData = await telegramService.getChannelFiles(bucket.channel_id, bucket.access_hash, bucket.id, 1, 500);
      for (const f of channelData.files) {
        const fp = normalizeFolderPath(f.folder_path);
        if (fp === sourcePath || fp.startsWith(`${sourcePath}/`)) {
          const nextFp = targetPath + fp.slice(sourcePath.length);
          const msgId = safeDecryptId(f.msg_id, bucket.id) || (isFinite(f.msg_id) ? parseInt(f.msg_id, 10) : null);
          if (msgId) {
            await telegramService.updateMessageCaption(bucket.channel_id, bucket.access_hash, msgId, nextFp);
          }
        }
      }

      return res.status(200).json({
        status: true,
        message: 'Folder updated successfully',
        sourcePath,
        targetPath,
      });
    }

    return res.status(422).json({ status: false, message: 'Invalid move type.' });
  } catch (error) {
    console.error('Move item error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

const deleteFolder = async (req, res) => {
  try {
    const bucketId = req.params.bucket || req.params.bucketId;
    const userId = req.user.id;
    const bucket = db
      .prepare("SELECT * FROM buckets WHERE id = ? AND user_id = ? AND COALESCE(kind, 'drive') = 'drive'")
      .get(bucketId, userId);

    if (!bucket) {
      return res.status(404).json({ status: false, message: 'Bucket not found.' });
    }

    const targetPath = normalizeFolderPath(req.body?.path || req.query?.path || '');
    if (!targetPath) {
      return res.status(422).json({ status: false, message: 'Folder path is required.' });
    }

    // 1. Delete folder & nested subfolder rows
    db.prepare('DELETE FROM folders WHERE bucket_id = ? AND (path = ? OR path LIKE ?)')
      .run(bucket.id, targetPath, `${targetPath}/%`);

    // 2. Cancel queued uploads inside this folder
    const queued = db
      .prepare("SELECT id, file_path FROM upload_queues WHERE bucket_id = ? AND status IN ('pending', 'processing', 'uploading_to_cloud') AND (folder_path = ? OR folder_path LIKE ?)")
      .all(bucket.id, targetPath, `${targetPath}/%`);
    for (const q of queued) {
      db.prepare("UPDATE upload_queues SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(q.id);
      try { if (fs.existsSync(q.file_path)) fs.unlinkSync(q.file_path); } catch (_) {}
    }

    // 3. Delete files inside this folder & subfolders from Telegram
    const channelData = await telegramService.getChannelFiles(bucket.channel_id, bucket.access_hash, bucket.id, 1, 500);
    const msgIdsToDelete = [];
    for (const f of channelData.files) {
      const fp = normalizeFolderPath(f.folder_path);
      if (fp === targetPath || fp.startsWith(`${targetPath}/`)) {
        const msgId = safeDecryptId(f.msg_id, bucket.id) || (isFinite(f.msg_id) ? parseInt(f.msg_id, 10) : null);
        if (msgId && msgId > 0) msgIdsToDelete.push(msgId);
      }
    }

    if (msgIdsToDelete.length > 0) {
      await telegramService.deleteMessages(bucket.channel_id, bucket.access_hash, msgIdsToDelete);
    }

    return res.status(200).json({
      status: true,
      message: 'Folder deleted successfully',
      deletedFiles: msgIdsToDelete.length + queued.length,
    });
  } catch (error) {
    console.error('Delete folder error:', error);
    return res.status(500).json({ status: false, message: 'Server error: ' + error.message });
  }
};

module.exports = {
  createBucket,
  listBuckets,
  editBucket,
  deleteBucket,
  shareBucket,
  endShare,
  displayBucket,
  createFolder,
  moveItem,
  deleteFolder,
};
