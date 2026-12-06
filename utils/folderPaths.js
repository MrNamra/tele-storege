const db = require('../config/db');

const CAPTION_PREFIX = 'dir:';

function normalizeFolderPath(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
}

function encodeFolderCaption(folderPath) {
  const norm = normalizeFolderPath(folderPath);
  return norm ? `${CAPTION_PREFIX}${norm}` : '';
}

function decodeFolderCaption(caption) {
  if (typeof caption !== 'string') return '';
  const trimmed = caption.trim();
  if (trimmed.startsWith(CAPTION_PREFIX)) {
    return normalizeFolderPath(trimmed.slice(CAPTION_PREFIX.length));
  }
  return '';
}

function splitRelativeFilePath(rawName, baseFolderPath = '') {
  const cleanName = String(rawName || 'file').replace(/\\/g, '/');
  const parts = cleanName.split('/').map((s) => s.trim()).filter((s) => s && s !== '.' && s !== '..');
  const fileName = parts.length > 0 ? parts[parts.length - 1] : 'file';
  const relDir = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
  const combined = [normalizeFolderPath(baseFolderPath), relDir].filter(Boolean).join('/');
  return { fileName, folderPath: normalizeFolderPath(combined) };
}

function ensureFolderHierarchy(bucketId, folderPath) {
  const norm = normalizeFolderPath(folderPath);
  if (!norm) return '';

  const insert = db.prepare('INSERT OR IGNORE INTO folders (bucket_id, path) VALUES (?, ?)');
  const segments = norm.split('/');
  let acc = '';
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    insert.run(bucketId, acc);
  }
  return norm;
}

function listAllFolderPaths(bucketId, files = []) {
  const rows = db.prepare('SELECT path, created_at FROM folders WHERE bucket_id = ?').all(bucketId);
  const map = new Map();
  for (const r of rows) {
    const norm = normalizeFolderPath(r.path);
    if (norm) map.set(norm, r.created_at || null);
  }

  for (const f of files) {
    const fp = normalizeFolderPath(f.folder_path);
    if (!fp) continue;
    let acc = '';
    for (const seg of fp.split('/')) {
      acc = acc ? `${acc}/${seg}` : seg;
      if (!map.has(acc)) map.set(acc, null);
    }
  }
  return map;
}

function getDirectChildFolders(bucketId, currentPath, files = []) {
  const normCurrent = normalizeFolderPath(currentPath);
  const prefix = normCurrent ? `${normCurrent}/` : '';
  const allPaths = listAllFolderPaths(bucketId, files);
  const children = new Map();

  for (const [fullPath, createdAt] of allPaths.entries()) {
    if (prefix && !fullPath.startsWith(prefix)) continue;
    const rest = prefix ? fullPath.slice(prefix.length) : fullPath;
    if (!rest) continue;
    const childName = rest.split('/')[0];
    const childPath = prefix ? `${prefix}${childName}` : childName;
    if (!children.has(childPath)) {
      children.set(childPath, {
        name: childName,
        path: childPath,
        created_at: fullPath === childPath ? createdAt : null,
      });
    }
  }

  return Array.from(children.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function isKnownFolder(bucketId, targetPath, files = []) {
  const norm = normalizeFolderPath(targetPath);
  if (!norm) return true;
  return listAllFolderPaths(bucketId, files).has(norm);
}

function getBreadcrumbs(currentPath) {
  const norm = normalizeFolderPath(currentPath);
  if (!norm) return [];
  const crumbs = [];
  let acc = '';
  for (const name of norm.split('/')) {
    acc = acc ? `${acc}/${name}` : name;
    crumbs.push({ name, path: acc });
  }
  return crumbs;
}

module.exports = {
  normalizeFolderPath,
  encodeFolderCaption,
  decodeFolderCaption,
  splitRelativeFilePath,
  ensureFolderHierarchy,
  listAllFolderPaths,
  getDirectChildFolders,
  isKnownFolder,
  getBreadcrumbs,
};
