const { TelegramClient, Api } = require('telegram');
const { strippedPhotoToJpg } = require('telegram/Utils');
const { StringSession } = require('telegram/sessions');
const { ConnectionTCPFull } = require('telegram/network/connection/TCPFull');
const { Logger, LogLevel } = require('telegram/extensions/Logger');
const bigInt = require('big-integer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const mime = require('mime-types');
const { safeEncryptId, safeDecryptId, isCompactSignedIdForBucket } = require('../utils/crypto');
const { getThumbnailsDir, safeMkdirSync } = require('../utils/storagePaths');
const { isHeicFile, extractHeicThumbnail, convertHeicToJpeg } = require('../utils/heicProcessor');
const { encodeFolderCaption, decodeFolderCaption } = require('../utils/folderPaths');

function extractVideoThumbnail(filePath) {
  const tmpThumb = path.join(os.tmpdir(), `cv_thumb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`);
  const opts = { timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-analyzeduration', '50M', '-probesize', '50M', '-ss', '00:00:00.5', '-i', filePath, '-vframes', '1', '-vf', 'scale=320:-2', '-q:v', '3', tmpThumb, '-y'], opts);
    } catch (_) {
      try {
        execFileSync('ffmpeg', ['-v', 'error', '-analyzeduration', '50M', '-probesize', '50M', '-i', filePath, '-ss', '00:00:00', '-vframes', '1', '-vf', 'scale=320:-2', '-q:v', '3', tmpThumb, '-y'], opts);
      } catch (_) {}
    }
    if (fs.existsSync(tmpThumb) && fs.statSync(tmpThumb).size > 0) {
      return tmpThumb;
    }
  } catch (_) {}
  return null;
}

function probeVideoMeta(filePath) {
  try {
    const raw = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim().split('\n');
    return {
      w: parseInt(raw[0], 10) || 0,
      h: parseInt(raw[1], 10) || 0,
      duration: parseFloat(raw[2]) || 0,
    };
  } catch (_) {
    return { w: 0, h: 0, duration: 0 };
  }
}

// Telegram MTProto TCP connection forced to port 443 (HTTPS) to bypass ISP port 80 restrictions/blocks
class ConnectionTCP443 extends ConnectionTCPFull {
  constructor(args) {
    super({ ...args, port: 443 });
  }
}

const sessionFile = path.join(__dirname, '../storage/telegram/session.txt');
const apiId = parseInt(process.env.TELEGRAM_API_ID === '824488511' ? '27622442' : (process.env.TELEGRAM_API_ID || '27622442'), 10);
const apiHash = process.env.TELEGRAM_API_HASH || 'd21311e9010f410a84606f286a45939a';

let clientInstance = null;
let clientConnectingPromise = null;
const strippedCache = new Map(); // In-memory cache for stripped thumbnail buffers (<1KB each)

function getSessionString() {
  if (process.env.TELEGRAM_STRING_SESSION) {
    return process.env.TELEGRAM_STRING_SESSION.trim();
  }
  if (fs.existsSync(sessionFile)) {
    return fs.readFileSync(sessionFile, 'utf8').trim();
  }
  return '';
}

function saveSessionString(sessionStr) {
  try {
    const dir = path.dirname(sessionFile);
    safeMkdirSync(dir);
    fs.writeFileSync(sessionFile, sessionStr, 'utf8');
  } catch (err) {
    console.error('Failed to save session file:', err.message);
  }
}

async function getClient() {
  if (clientInstance && clientInstance.connected) {
    return clientInstance;
  }

  if (clientConnectingPromise) {
    return clientConnectingPromise;
  }

  clientConnectingPromise = (async () => {
    try {
      if (clientInstance) {
        // Re-use existing client instance instead of leaking new ones
        if (!clientInstance.connected) {
          try {
            await clientInstance.connect();
          } catch (err) {
            console.warn('[Telegram] Reconnect notice:', err.message);
          }
        }
        return clientInstance;
      }

      const sessionStr = getSessionString();
      const stringSession = new StringSession(sessionStr);

      const client = new TelegramClient(stringSession, apiId, apiHash, {
        connection: ConnectionTCP443,
        connectionRetries: 5,
        retryDelay: 2000,
        autoReconnect: true,
        useWSS: false,
        baseLogger: new Logger(LogLevel.WARN),
      });

      client.onError = async (err) => {
        // Suppress benign background keepalive ping timeouts
        if (err && (err.message === 'TIMEOUT' || err.message?.includes('TIMEOUT'))) {
          return;
        }
        console.warn('[Telegram Client Notice]', err?.message || err);
      };

      try {
        await client.connect();
        if (!sessionStr && process.env.BOT_TOKEN) {
          await client.start({ botAuthToken: process.env.BOT_TOKEN });
          saveSessionString(client.session.save());
        }
      } catch (err) {
        console.warn('[Telegram] Connect notice:', err.message);
      }

      clientInstance = client;
      return client;
    } finally {
      clientConnectingPromise = null;
    }
  })();

  return clientConnectingPromise;
}

async function disconnectClient() {
  if (clientInstance) {
    try {
      await clientInstance.disconnect();
    } catch {}
    clientInstance = null;
  }
}

async function isAuthorized() {
  try {
    const client = await getClient();
    return await client.isUserAuthorized();
  } catch {
    return false;
  }
}

function getInputPeer(channelId, accessHash) {
  const cleanId = channelId.toString().replace(/^-100/, '').replace(/^-/, '');
  if (accessHash) {
    return new Api.InputPeerChannel({
      channelId: bigInt(cleanId),
      accessHash: bigInt(accessHash),
    });
  }
  return bigInt(cleanId);
}

function detectImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  // GIF: 47 49 46 38
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  // WEBP: RIFF....WEBP
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function isValidImageBuffer(buf) {
  return detectImageMime(buf) !== null;
}

// Convert Telegram stripped thumbnail bytes into valid JPEG using GramJS official JFIF header reconstruction
function extractStrippedJpeg(rawBytes) {
  if (!rawBytes || rawBytes.length < 3) return null;
  try {
    const jpg = strippedPhotoToJpg(rawBytes);
    if (jpg && isValidImageBuffer(jpg)) {
      return jpg;
    }
  } catch (err) {
    console.warn('[extractStrippedJpeg] Failed:', err.message);
  }
  return null;
}

async function createPrivateChannel(name) {
  const client = await getClient();
  const result = await client.invoke(
    new Api.channels.CreateChannel({
      title: name,
      about: 'Bucket Storage Private Channel',
      broadcast: true,
      megagroup: false,
    })
  );

  const chat = result.chats[0];
  return {
    channel_id: `-${chat.id}`,
    access_hash: chat.accessHash ? chat.accessHash.toString() : null,
  };
}

async function updateChannelName(channelId, accessHash, newName) {
  const client = await getClient();
  await client.invoke(
    new Api.channels.EditTitle({
      channel: getInputPeer(channelId, accessHash),
      title: newName,
    })
  );
  return true;
}

async function deleteChannel(channelId, accessHash) {
  const client = await getClient();
  try {
    await client.invoke(
      new Api.channels.DeleteChannel({
        channel: getInputPeer(channelId, accessHash),
      })
    );
    return true;
  } catch (err) {
    try {
      await client.invoke(
        new Api.channels.LeaveChannel({
          channel: getInputPeer(channelId, accessHash),
        })
      );
      return true;
    } catch {
      throw err;
    }
  }
}

async function getChannelFiles(channelId, accessHash, bucketId, page = 1, perPage = 15) {
  const client = await getClient();
  const peer = getInputPeer(channelId, accessHash);

  page = Math.max(1, parseInt(page, 10) || 1);
  perPage = Math.max(1, Math.min(1000, parseInt(perPage, 10) || 15));

  const emptyResponse = {
    files: [],
    pagination: {
      currentPage: page,
      perPage,
      totalFiles: 0,
      totalPages: 1,
    },
    totalStorage: 0,
  };

  let messages = [];
  try {
    const isAuth = await isAuthorized();
    if (!isAuth) {
      console.warn('[Telegram] Client not authorized yet. Run "npm run telegram:login" to authenticate.');
      return emptyResponse;
    }

    messages = await client.getMessages(peer, {
      limit: perPage,
      addOffset: (page - 1) * perPage,
    });
  } catch (err) {
    console.warn(`[Telegram] getChannelFiles notice for ${channelId}:`, err.message);
    return emptyResponse;
  }

  const files = [];
  let totalStorageBytes = 0;

  for (const msg of messages) {
    if (!msg.media) continue;

    const encId = safeEncryptId(msg.id, bucketId);
    let type = 'document';
    let mimeType = 'application/octet-stream';
    let fileName = `file_${msg.id}`;
    let size = 0;

    if (msg.photo) {
      type = 'photo';
      mimeType = 'image/jpeg';
      fileName = `photo_${msg.id}.jpg`;
      const sizes = msg.photo.sizes || [];
      if (sizes.length > 0) {
        const largest = sizes[sizes.length - 1];
        size = largest.size || (largest.sizes ? largest.sizes[largest.sizes.length - 1] : 0);
      }
    } else if (msg.document) {
      const doc = msg.document;
      mimeType = doc.mimeType || 'application/octet-stream';
      size = Number(doc.size || 0);

      if (doc.attributes) {
        for (const attr of doc.attributes) {
          if (attr.fileName) fileName = attr.fileName;
          if (attr.className === 'DocumentAttributeVideo') type = 'video';
          if (attr.className === 'DocumentAttributeAudio' && type !== 'video') type = 'audio';
        }
      }

      if (type === 'document') {
        if (mimeType.startsWith('video/')) type = 'video';
        else if (mimeType.startsWith('audio/')) type = 'audio';
        else if (mimeType.startsWith('image/')) type = 'photo';
        else if (fileName) {
          if (/\.(mov|mp4|m4v|mkv|webm|avi|flv|wmv|ts)$/i.test(fileName)) {
            type = 'video';
            if (mimeType === 'application/octet-stream') mimeType = mime.lookup(fileName) || 'video/quicktime';
          } else if (/\.(jpe?g|png|gif|webp|heic|heif|bmp|svg)$/i.test(fileName)) {
            type = 'photo';
            if (mimeType === 'application/octet-stream') mimeType = mime.lookup(fileName) || 'image/jpeg';
          } else if (/\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(fileName)) {
            type = 'audio';
            if (mimeType === 'application/octet-stream') mimeType = mime.lookup(fileName) || 'audio/mpeg';
          }
        }
      }
    } else {
      continue;
    }

    totalStorageBytes += size;

    files.push({
      msg_id: encId,
      date: msg.date,
      type,
      file_name: fileName,
      folder_path: decodeFolderCaption(msg.message || ''),
      mime_type: mimeType,
      size,
      thumbnail: `/t/${bucketId}/${encId}`,
      stream_url: `/s/${bucketId}/${encId}`,
    });
  }

  const totalFiles = (page - 1) * perPage + files.length;
  const totalStorageMB = Math.round((totalStorageBytes / (1024 * 1024)) * 100) / 100;

  return {
    files,
    pagination: {
      currentPage: page,
      perPage,
      totalFiles: files.length === perPage ? totalFiles + 1 : totalFiles,
      totalPages: files.length === perPage ? page + 1 : Math.max(1, page),
    },
    totalStorage: totalStorageMB,
  };
}

async function getMessageById(channelId, accessHash, msgId) {
  const client = await getClient();
  const peer = getInputPeer(channelId, accessHash);
  const messages = await client.getMessages(peer, { ids: [Number(msgId)] });
  return messages && messages.length > 0 ? messages[0] : null;
}

function serveFallbackBadge(res, mimeType) {
  let color = '#6366f1';
  let label = 'FILE';
  if (mimeType) {
    const m = String(mimeType).toLowerCase();
    if (m.startsWith('video/')) { color = '#ef4444'; label = 'VIDEO'; }
    else if (m.startsWith('audio/')) { color = '#8b5cf6'; label = 'AUDIO'; }
    else if (m.includes('pdf')) { color = '#dc2626'; label = 'PDF'; }
    else if (m.includes('zip') || m.includes('tar') || m.includes('compressed') || m.includes('rar') || m.includes('7z')) { color = '#f59e0b'; label = 'ZIP'; }
    else if (m.startsWith('image/')) { color = '#10b981'; label = 'IMG'; }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="160" height="160">
    <rect width="160" height="160" rx="16" fill="#f8fafc"/>
    <rect x="25" y="20" width="110" height="120" rx="12" fill="white" stroke="#e2e8f0" stroke-width="2"/>
    <rect x="40" y="36" width="80" height="38" rx="8" fill="${color}" opacity="0.12"/>
    <text x="80" y="60" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="700" fill="${color}" text-anchor="middle" letter-spacing="1">${label}</text>
    <circle cx="80" cy="104" r="16" fill="${color}"/>
    <path d="M75 96 L89 104 L75 112 Z" fill="white"/>
  </svg>`;

  res.writeHead(200, {
    'Content-Type': 'image/svg+xml',
    'Cache-Control': 'public, max-age=604800, immutable',
    'Access-Control-Allow-Origin': '*',
  });
  return res.end(svg);
}

function findBestThumb(sizes) {
  if (!Array.isArray(sizes) || sizes.length === 0) return null;
  const validSizes = sizes.filter(
    (s) => s && (s.className === 'PhotoSize' || s.className === 'PhotoSizeProgressive' || s.className === 'PhotoCachedSize' || s.className === 'VideoSize')
  );
  if (validSizes.length === 0) return null;
  // 1. Prefer standard Telegram 'm' thumbnail (~320px, optimal balance of sharp quality & speed)
  const mThumb = validSizes.find((s) => s.type === 'm');
  if (mThumb) return mThumb;
  // 2. Otherwise prefer size around 200px-500px
  const mediumThumb = validSizes.find((s) => s.w && s.w >= 200 && s.w <= 500);
  if (mediumThumb) return mediumThumb;
  // 3. Otherwise pick size >= 200px or the largest available non-stripped size
  const sorted = [...validSizes].sort((a, b) => (a.w || a.size || 0) - (b.w || b.size || 0));
  return sorted.find((s) => (s.w || 0) >= 200) || sorted[sorted.length - 1];
}

// Crisp, proper-resolution thumbnail streaming with RAM + disk cache
async function streamThumbnail(channelId, accessHash, msgId, req, res, bucketId = null, fileId = null) {
  const cacheKey = `${channelId}_${msgId}`;

  // 1. Check RAM memory cache
  if (strippedCache.has(cacheKey)) {
    const cached = strippedCache.get(cacheKey);
    const buf = Buffer.isBuffer(cached) ? cached : (cached && cached.buf);
    const detectedMime = (cached && cached.mime) || detectImageMime(buf);
    if (buf && buf.length >= 3000 && detectedMime) {
      res.writeHead(200, {
        'Content-Type': detectedMime,
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=604800, immutable',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(buf);
    }
  }

  // 2. Check persistent disk cache (ignore old <3KB low-res stripped thumbs)
  const cleanChannel = String(channelId).replace(/[^a-zA-Z0-9_-]/g, '');
  const thumbCacheDir = getThumbnailsDir();
  const cacheFilePath = path.join(thumbCacheDir, `thumb_${cleanChannel}_${msgId}.jpg`);
  if (fs.existsSync(cacheFilePath)) {
    try {
      const buf = fs.readFileSync(cacheFilePath);
      const detectedMime = detectImageMime(buf);
      if (buf.length >= 3000 && detectedMime) {
        strippedCache.set(cacheKey, { buf, mime: detectedMime });
        res.writeHead(200, {
          'Content-Type': detectedMime,
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=604800, immutable',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(buf);
      } else {
        try { fs.unlinkSync(cacheFilePath); } catch (_) {}
      }
    } catch (_) {}
  }

  const msg = await getMessageById(channelId, accessHash, msgId);
  if (!msg || !msg.media) {
    return serveFallbackBadge(res, null);
  }

  const photoSizes = msg.photo ? (msg.photo.sizes || []) : [];
  const docThumbs = (msg.document && Array.isArray(msg.document.thumbs)) ? msg.document.thumbs : [];
  const candidateSizes = photoSizes.length > 0 ? photoSizes : docThumbs;
  const bestThumb = findBestThumb(candidateSizes);

  // 3. Download proper ~320px thumbnail via Telegram client
  if (bestThumb || msg.photo) {
    try {
      const client = await getClient();
      const downloadParam = bestThumb ? { thumb: bestThumb } : (msg.photo ? { thumb: 'm' } : undefined);
      const thumbBuf = await client.downloadMedia(msg, downloadParam || {});
      if (thumbBuf && thumbBuf.length > 0 && isValidImageBuffer(thumbBuf)) {
        const detectedMime = detectImageMime(thumbBuf) || 'image/jpeg';
        strippedCache.set(cacheKey, { buf: thumbBuf, mime: detectedMime });

        res.writeHead(200, {
          'Content-Type': detectedMime,
          'Content-Length': thumbBuf.length,
          'Cache-Control': 'public, max-age=604800, immutable',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(thumbBuf);
      }
    } catch (err) {
      console.warn(`[Thumbnail] downloadMedia notice for ${channelId}/${msgId}:`, err.message);
    }
  }

  // 4. Fallback: decode stripped thumbnail if downloadMedia wasn't possible
  const allThumbs = [...photoSizes, ...docThumbs];
  for (const t of allThumbs) {
    if (t.className === 'PhotoStrippedSize' && t.bytes) {
      const stripped = extractStrippedJpeg(t.bytes);
      if (stripped && isValidImageBuffer(stripped)) {
        strippedCache.set(cacheKey, { buf: stripped, mime: 'image/jpeg' });
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': stripped.length,
          'Cache-Control': 'public, max-age=604800, immutable',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(stripped);
      }
    }
  }

  // 5. Inspect filename and mime-type
  let docFileName = '';
  if (msg.document && msg.document.attributes) {
    for (const attr of msg.document.attributes) {
      if (attr.fileName) docFileName = attr.fileName;
    }
  }

  let mimeType = (msg.document && msg.document.mimeType) || (msg.photo ? 'image/jpeg' : null);
  if ((!mimeType || mimeType === 'application/octet-stream') && docFileName) {
    mimeType = mime.lookup(docFileName) || mimeType;
  }

  // 5a. If document is a HEIC/HEIF file and Telegram had no thumbnail, generate it via heif-thumbnailer
  if (isHeicFile(docFileName)) {
    const tmpHeic = path.join(os.tmpdir(), `dl_heic_th_${Date.now()}_${msgId}.heic`);
    try {
      const client = await getClient();
      await client.downloadMedia(msg, { outputFile: tmpHeic });
      if (fs.existsSync(tmpHeic)) {
        const thumbJpg = extractHeicThumbnail(tmpHeic, 400);
        if (thumbJpg && fs.existsSync(thumbJpg)) {
          const buf = fs.readFileSync(thumbJpg);
          try { fs.unlinkSync(thumbJpg); } catch (_) {}
          try { fs.unlinkSync(tmpHeic); } catch (_) {}
          strippedCache.set(cacheKey, { buf, mime: 'image/jpeg' });

          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=604800, immutable',
            'Access-Control-Allow-Origin': '*',
          });
          return res.end(buf);
        }
      }
    } catch (err) {
      console.warn(`[Thumbnail] HEIC extraction error for ${channelId}/${msgId}:`, err.message);
    } finally {
      try { if (fs.existsSync(tmpHeic)) fs.unlinkSync(tmpHeic); } catch (_) {}
    }
  }

  // 5b. If document is a video and Telegram had no thumbnail, extract a crisp frame via ffmpeg range stream
  const isVideoDoc =
    (mimeType && mimeType.startsWith('video/')) ||
    /\.(mov|mp4|m4v|mkv|webm|avi|flv|wmv|ts)$/i.test(docFileName);

  const bId = bucketId || (req && (req.params?.bucket || req.query?.bucket_id));
  const fId = fileId || (req && (req.params?.id || req.query?.file_id));

  if (isVideoDoc && bId && fId) {
    const tmpVideoThumb = path.join(os.tmpdir(), `dl_vid_th_${Date.now()}_${msgId}.jpg`);
    const port = process.env.PORT || 3000;
    const streamUrl = `http://127.0.0.1:${port}/s/${bId}/${fId}`;
    const opts = { timeout: 12000, stdio: ['ignore', 'pipe', 'pipe'] };

    try {
      try {
        execFileSync('ffmpeg', ['-v', 'error', '-analyzeduration', '10M', '-probesize', '10M', '-ss', '00:00:00.5', '-i', streamUrl, '-vframes', '1', '-vf', 'scale=320:-2', '-q:v', '3', tmpVideoThumb, '-y'], opts);
      } catch (_) {
        try {
          execFileSync('ffmpeg', ['-v', 'error', '-analyzeduration', '10M', '-probesize', '10M', '-ss', '00:00:00', '-i', streamUrl, '-vframes', '1', '-vf', 'scale=320:-2', '-q:v', '3', tmpVideoThumb, '-y'], opts);
        } catch (_) {}
      }

      if (fs.existsSync(tmpVideoThumb) && fs.statSync(tmpVideoThumb).size > 0) {
        const buf = fs.readFileSync(tmpVideoThumb);
        try { fs.unlinkSync(tmpVideoThumb); } catch (_) {}
        strippedCache.set(cacheKey, { buf, mime: 'image/jpeg' });

        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=604800, immutable',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(buf);
      }
    } catch (err) {
      console.warn(`[Thumbnail] Video extraction notice for ${channelId}/${msgId}:`, err.message);
    } finally {
      try { if (fs.existsSync(tmpVideoThumb)) fs.unlinkSync(tmpVideoThumb); } catch (_) {}
    }
  }

  // 6. Fallback badge if no thumbnail available
  return serveFallbackBadge(res, mimeType);
}

// Smooth streaming with HTTP 206 Byte Range support directly from Telegram
async function streamMedia(channelId, accessHash, msgId, req, res, forceDownload = false) {
  const msg = await getMessageById(channelId, accessHash, msgId);
  if (!msg || !msg.media) {
    return res.status(404).json({ status: false, message: 'File not found' });
  }

  let mimeType = 'application/octet-stream';
  let fileName = `file_${msgId}`;
  let fileSize = 0;

  if (msg.photo) {
    mimeType = 'image/jpeg';
    fileName = `photo_${msgId}.jpg`;
    const sizes = msg.photo.sizes || [];
    if (sizes.length > 0) {
      const largest = sizes[sizes.length - 1];
      fileSize = largest.size || (largest.sizes ? largest.sizes[largest.sizes.length - 1] : 0);
    }
  } else if (msg.document) {
    const doc = msg.document;
    mimeType = doc.mimeType || 'application/octet-stream';
    fileSize = Number(doc.size || 0);
    if (doc.attributes) {
      for (const attr of doc.attributes) {
        if (attr.fileName) fileName = attr.fileName;
      }
    }
  }

  const disposition = forceDownload ? 'attachment' : 'inline';

  // Support HEIC web-preview transcoding (when viewed in browser or requested as JPG)
  const isHeic = isHeicFile(fileName);
  const wantsJpg = req.query && (req.query.format === 'jpg' || req.query.format === 'jpeg');

  if (isHeic && (!forceDownload || wantsJpg)) {
    const tmpHeic = path.join(os.tmpdir(), `dl_heic_prev_${Date.now()}_${msgId}.heic`);
    let prevJpg = null;
    try {
      const client = await getClient();
      await client.downloadMedia(msg, { outputFile: tmpHeic });
      if (fs.existsSync(tmpHeic)) {
        prevJpg = convertHeicToJpeg(tmpHeic, 2048);
        try { fs.unlinkSync(tmpHeic); } catch (_) {}

        if (prevJpg && fs.existsSync(prevJpg)) {
          const stats = fs.statSync(prevJpg);
          const outName = wantsJpg ? fileName.replace(/\.(heic|heif)$/i, '.jpg') : fileName;
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': stats.size,
            'Cache-Control': 'public, max-age=86400',
            'Content-Disposition': `${disposition}; filename="${encodeURIComponent(outName)}"`,
            'Access-Control-Allow-Origin': '*',
          });

          const readStream = fs.createReadStream(prevJpg);
          const cleanup = () => {
            try { if (prevJpg && fs.existsSync(prevJpg)) fs.unlinkSync(prevJpg); } catch (_) {}
          };
          readStream.on('close', cleanup);
          readStream.on('error', cleanup);
          res.on('finish', cleanup);
          res.on('close', cleanup);
          return readStream.pipe(res);
        }
      }
    } catch (err) {
      console.warn(`[HEIC] Preview conversion error for ${channelId}/${msgId}:`, err.message);
      try { if (prevJpg && fs.existsSync(prevJpg)) fs.unlinkSync(prevJpg); } catch (_) {}
    } finally {
      try { if (fs.existsSync(tmpHeic)) fs.unlinkSync(tmpHeic); } catch (_) {}
    }
  }

  // Support HEAD request for probing metadata (safari, chrome, video players)
  if (req.method === 'HEAD') {
    return res.writeHead(200, {
      'Content-Type': mimeType,
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `${disposition}; filename="${encodeURIComponent(fileName)}"`,
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    }).end();
  }

  const client = await getClient();
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    const parts = rangeHeader.replace(/bytes=/, '').split('-');
    let start = parts[0] ? parseInt(parts[0], 10) : 0;
    let end = parts[1] ? parseInt(parts[1], 10) : 0;

    if (parts[0] === '' && parts[1] !== '') {
      // Suffix range (last N bytes, e.g. for MP4 moov metadata)
      const suffix = parseInt(parts[1], 10);
      start = fileSize > 0 ? Math.max(0, fileSize - suffix) : 0;
      end = fileSize > 0 ? fileSize - 1 : 0;
    } else if (parts[0] !== '' && parts[1] === '') {
      // Open-ended range (stream in smooth 2MB window)
      const windowSize = 2 * 1024 * 1024;
      end = fileSize > 0 ? Math.min(fileSize - 1, start + windowSize - 1) : start + windowSize - 1;
    } else {
      end = fileSize > 0 ? Math.min(fileSize - 1, end) : end;
    }

    if (fileSize > 0 && start >= fileSize) {
      res.writeHead(416, {
        'Content-Range': `bytes */${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end();
    }

    const bytesToRead = end - start + 1;

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize || '*'}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': bytesToRead,
      'Content-Type': mimeType,
      'Content-Disposition': `${disposition}; filename="${encodeURIComponent(fileName)}"`,
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    });

    let isAborted = false;
    res.on('close', () => { isAborted = true; });

    const downloadChunkSize = 256 * 1024;
    const maxChunks = Math.ceil(bytesToRead / downloadChunkSize) + 2;
    let bytesSent = 0;

    try {
      for await (const chunk of client.iterDownload({
        file: msg.media,
        offset: bigInt(start),
        limit: maxChunks,
        chunkSize: downloadChunkSize,
        requestSize: downloadChunkSize,
      })) {
        if (isAborted) break;
        const remaining = bytesToRead - bytesSent;
        if (remaining <= 0) break;

        const toSend = Math.min(chunk.length, remaining);
        const slice = chunk.length === toSend ? chunk : chunk.subarray(0, toSend);
        bytesSent += toSend;

        if (!res.write(slice)) {
          await new Promise((resolve) => res.once('drain', resolve));
        }

        if (bytesSent >= bytesToRead) break;
      }
    } catch (err) {
      if (!isAborted) console.error('Streaming chunk error:', err.message);
    } finally {
      if (!isAborted) res.end();
    }
  } else {
    // Full content download / stream
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': mimeType,
      'Content-Disposition': `${disposition}; filename="${encodeURIComponent(fileName)}"`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    });

    let isAborted = false;
    res.on('close', () => { isAborted = true; });

    try {
      for await (const chunk of client.iterDownload({
        file: msg.media,
        offset: bigInt.zero,
        chunkSize: 512 * 1024,
        requestSize: 512 * 1024,
      })) {
        if (isAborted) break;
        if (!res.write(chunk)) {
          await new Promise((resolve) => res.once('drain', resolve));
        }
      }
    } catch (err) {
      if (!isAborted) console.error('Download stream error:', err.message);
    } finally {
      if (!isAborted) res.end();
    }
  }
}

async function uploadFileToChannel(channelId, accessHash, filePath, originalName, progressCallback, folderPath = '') {
  const client = await getClient();
  const peer = getInputPeer(channelId, accessHash);

  const mimeType = mime.lookup(originalName) || 'application/octet-stream';
  const isVideo = mimeType.startsWith('video/') || /\.(mov|mp4|m4v|mkv|webm|avi|flv|wmv|ts)$/i.test(originalName);
  const isAudio = mimeType.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(originalName);
  const isHeic = isHeicFile(originalName);

  const attributes = [
    new Api.DocumentAttributeFilename({ fileName: originalName }),
  ];

  let tmpThumb = null;
  if (isVideo) {
    const meta = probeVideoMeta(filePath);
    attributes.push(
      new Api.DocumentAttributeVideo({
        duration: meta.duration,
        w: meta.w,
        h: meta.h,
        supportsStreaming: true,
      })
    );
    tmpThumb = extractVideoThumbnail(filePath);
  } else if (isAudio) {
    attributes.push(
      new Api.DocumentAttributeAudio({
        duration: 0,
        voice: false,
      })
    );
  } else if (isHeic) {
    tmpThumb = extractHeicThumbnail(filePath, 400);
  }

  try {
    const fileSize = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
    // Multi-worker parallel chunk streaming for high-speed cloud transfer (up to 8 parallel workers)
    const workers = fileSize > 50 * 1024 * 1024 ? 8 : (fileSize > 10 * 1024 * 1024 ? 4 : 2);

    const caption = encodeFolderCaption(folderPath);
    const sendOptions = {
      file: filePath,
      fileSize,
      forceDocument: true,
      supportsStreaming: isVideo,
      attributes,
      workers,
      progressCallback: (progress) => {
        if (typeof progressCallback === 'function') {
          progressCallback(progress);
        }
      },
    };
    if (caption) {
      sendOptions.caption = caption;
    }
    if (tmpThumb && fs.existsSync(tmpThumb)) {
      sendOptions.thumb = tmpThumb;
    }

    const result = await client.sendFile(peer, sendOptions);
    return result;
  } finally {
    if (tmpThumb && fs.existsSync(tmpThumb)) {
      try { fs.unlinkSync(tmpThumb); } catch (_) {}
    }
  }
}

async function updateMessageCaption(channelId, accessHash, msgId, folderPath = '') {
  const client = await getClient();
  const peer = getInputPeer(channelId, accessHash);
  const text = encodeFolderCaption(folderPath);
  await client.editMessage(peer, {
    message: Number(msgId),
    text,
  });
  return true;
}

async function deleteMessages(channelId, accessHash, msgIds) {
  const client = await getClient();
  const peer = getInputPeer(channelId, accessHash);
  const ids = msgIds.map((id) => Number(id));
  await client.deleteMessages(peer, ids, { revoke: true });
  return true;
}

module.exports = {
  getClient,
  disconnectClient,
  isAuthorized,
  saveSessionString,
  createPrivateChannel,
  updateChannelName,
  deleteChannel,
  getChannelFiles,
  getMessageById,
  streamThumbnail,
  streamMedia,
  serveFallbackBadge,
  uploadFileToChannel,
  updateMessageCaption,
  deleteMessages,
  isHeicFile,
  extractHeicThumbnail,
  extractVideoThumbnail,
  convertHeicToJpeg,
};
