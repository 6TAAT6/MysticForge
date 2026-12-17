import {
  constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// 仅匹配 Vite 带 8 位内容哈希的构建产物（允许 base64url 连字符），绝不匹配固定图片名或无关文本文件。
const HASHED_BUNDLE = /^[^/]+-[A-Za-z0-9_-]{8}\.(?:js|mjs|css|woff2?|webp|png|jpg|jpeg|svg)$/;
const ARCHIVE_INDEX_FILE = '.archive-index.json';

function manifestHashedNames(sourceAssetsDir) {
  const parentDir = path.dirname(path.resolve(sourceAssetsDir));
  for (const name of ['version.json', 'assets-manifest.json']) {
    const manifestPath = path.join(parentDir, name);
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (Array.isArray(parsed?.hashedAssets)) {
        return new Set(
          parsed.hashedAssets.filter(
            (item) => typeof item === 'string' && !item.includes('/') && !item.includes('\\') && !item.startsWith('.'),
          ),
        );
      }
    } catch {
      // 清单不可读时继续尝试或回退哈希正则
    }
  }
  return null;
}

function readArchiveIndex(archiveDir) {
  const indexPath = path.join(archiveDir, ARCHIVE_INDEX_FILE);
  if (!existsSync(indexPath)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
    if (Array.isArray(parsed?.files)) {
      return new Set(
        parsed.files.filter(
          (item) => typeof item === 'string' && !item.includes('/') && !item.includes('\\') && !item.startsWith('.'),
        ),
      );
    }
  } catch {
    // 索引损坏时忽略，仅按哈希规则识别归属
  }
  return new Set();
}

function writeArchiveIndex(archiveDir, files) {
  const indexPath = path.join(archiveDir, ARCHIVE_INDEX_FILE);
  const temp = path.join(archiveDir, `.${randomUUID()}.idx.tmp`);
  try {
    writeFileSync(temp, JSON.stringify({ files: [...files].sort() }, null, 2) + '\n', 'utf8');
    renameSync(temp, indexPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

function sourceAssetNames(directory) {
  const manifestSet = manifestHashedNames(directory);
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.startsWith('.') &&
      (manifestSet ? manifestSet.has(entry.name) : HASHED_BUNDLE.test(entry.name)))
    .map(entry => entry.name);
}

function managedArchiveNames(directory, trackedIndex) {
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.startsWith('.') &&
      (trackedIndex.has(entry.name) || HASHED_BUNDLE.test(entry.name)))
    .map(entry => entry.name);
}

export function archiveWebAssets({
  sourceAssetsDir, archiveDir, maxAgeMs = 30 * 24 * 60 * 60 * 1000, maxBytes = 300 * 1024 * 1024,
}) {
  return archiveWebAssetsInternal({ sourceAssetsDir, archiveDir, maxAgeMs, maxBytes });
}

function archiveWebAssetsInternal({
  sourceAssetsDir, archiveDir, maxAgeMs = 30 * 24 * 60 * 60 * 1000, maxBytes = 300 * 1024 * 1024,
}) {
  if (![maxAgeMs, maxBytes].every(n => Number.isFinite(n) && n >= 0)) {
    throw new RangeError('归档保留时间和容量须为非负数');
  }
  const current = new Set(sourceAssetNames(sourceAssetsDir));
  mkdirSync(archiveDir, { recursive: true });
  if (realpathSync(sourceAssetsDir) === realpathSync(archiveDir)) throw new Error('归档目录须与构建目录分开');
  const trackedIndex = readArchiveIndex(archiveDir);
  for (const name of current) {
    const temp = path.join(archiveDir, `.${randomUUID()}.tmp`);
    try {
      copyFileSync(path.join(sourceAssetsDir, name), temp, constants.COPYFILE_EXCL);
      renameSync(temp, path.join(archiveDir, name));
      trackedIndex.add(name);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  const cutoff = Date.now() - maxAgeMs;
  let bytes = 0;
  let removed = 0;
  const old = [];
  const remaining = new Set();
  for (const name of managedArchiveNames(archiveDir, trackedIndex)) {
    const file = path.join(archiveDir, name);
    const { size, mtimeMs } = statSync(file);
    bytes += size;
    remaining.add(name);
    if (!current.has(name)) old.push({ name, file, size, mtimeMs });
  }
  old.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const { name, file, size, mtimeMs } of old) {
    if (mtimeMs >= cutoff && bytes <= maxBytes) break;
    rmSync(file);
    remaining.delete(name);
    bytes -= size;
    removed++;
  }
  writeArchiveIndex(archiveDir, remaining);
  return { copied: current.size, removed, bytes };
}

if (import.meta.main) {
  const webDistDir = process.env.MYSTIC_WEB_DIST_DIR || 'dist';
  const sourceAssetsDir = process.argv[2] || path.join(webDistDir, 'assets');
  const archiveDir = process.argv[3] || process.env.MYSTIC_ARCHIVED_ASSETS_DIR ||
    path.join(process.env.MYSTIC_DATA_DIR || 'data', 'archived-assets');
  const mainResult = archiveWebAssets({ sourceAssetsDir, archiveDir });

  // 若同时存在内置 TapCanvas 构建产物，则同步归档到 archived-assets/tap-canvas，确保热更新旧画布标签页永不白屏
  const tapCanvasSourceDir = path.join(path.dirname(path.resolve(sourceAssetsDir)), 'tap-canvas', 'assets');
  let tapCanvasResult = null;
  if (existsSync(tapCanvasSourceDir)) {
    tapCanvasResult = archiveWebAssets({
      sourceAssetsDir: tapCanvasSourceDir,
      archiveDir: path.join(archiveDir, 'tap-canvas'),
    });
  }
  console.log(JSON.stringify(tapCanvasResult ? { ...mainResult, tapCanvas: tapCanvasResult } : mainResult));
}
