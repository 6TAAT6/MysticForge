import type { AppVersionInfo } from '../../shared/types';

export const DISMISSED_BUILD_KEY = 'mysticforge_dismissed_update_build';
export const RESTORE_POSITION_KEY = 'mysticforge_restore_position';

export function isNewServerBuild(clientBuildId: string, serverInfo: AppVersionInfo): boolean {
  if (!serverInfo.buildId || serverInfo.buildId === 'dev') return false;
  if (!clientBuildId || clientBuildId === 'dev') return false;
  return serverInfo.buildId !== clientBuildId;
}

export function isSameVersionInfo(a: AppVersionInfo | null, b: AppVersionInfo): boolean {
  if (!a) return false;
  return (
    a.version === b.version &&
    a.displayVersion === b.displayVersion &&
    a.buildId === b.buildId &&
    a.builtAt === b.builtAt &&
    a.minCompatibleVersion === b.minCompatibleVersion &&
    a.releaseNotes === b.releaseNotes
  );
}
