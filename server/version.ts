import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  APP_NAME, compareSemver, formatDisplayVersion, normalizeVersion, type AppVersionInfo,
} from '../shared/types.ts';
import { AppError } from './db.ts';

export function safeFile(root: string, relative: string): string | undefined {
  try {
    const base = realpathSync(root);
    const file = realpathSync(path.resolve(base, relative));
    const local = path.relative(base, file);
    if (path.isAbsolute(local) || local === '..' || local.startsWith(`..${path.sep}`)) {
      throw new AppError(403, '不允许访问该文件');
    }
    return statSync(file).isFile() ? file : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    if (code === 'ELOOP' || code === 'EACCES') throw new AppError(403, '不允许访问该文件');
    throw error;
  }
}

export function readVersion(webDistDir: string): AppVersionInfo {
  const manifest = safeFile(webDistDir, 'version.json');
  const raw = JSON.parse(readFileSync(manifest ?? path.resolve('package.json'), 'utf8'));
  const version = normalizeVersion(raw.version);
  const minimum = normalizeVersion(raw.minCompatibleVersion);
  const buildId = manifest && typeof raw.buildId === 'string' ? raw.buildId : 'dev';
  if (!/^[\x21-\x7e]+$/.test(buildId)) throw new Error('构建标识须为可见的 ASCII 字符');
  const hashedAssets = Array.isArray(raw.hashedAssets)
    ? raw.hashedAssets.filter((item: unknown): item is string =>
      typeof item === 'string' && !item.includes('/') && !item.includes('\\') && !item.startsWith('.'))
    : undefined;
  return {
    appName: APP_NAME, version, displayVersion: formatDisplayVersion(version), buildId,
    builtAt: typeof raw.builtAt === 'string' ? raw.builtAt : new Date().toISOString(),
    minCompatibleVersion: compareSemver(minimum, version) <= 0 ? minimum : version,
    releaseNotes: typeof raw.releaseNotes === 'string' ? raw.releaseNotes : '',
    ...(hashedAssets ? { hashedAssets } : {}),
  };
}
