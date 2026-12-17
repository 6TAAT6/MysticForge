import React, { useEffect, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { useAppVersion } from '../stores/version';

export interface UpdateNoticeBarProps {
  /** workspace：画布或项目编辑页（先保存草稿再更新）；app：首页/项目列表/资产等常规页面 */
  scene: 'workspace' | 'app';
}

export const UpdateNoticeBar = React.memo(function UpdateNoticeBar({
  scene,
}: UpdateNoticeBarProps) {
  const {
    displayVersion,
    latestInfo,
    hasUpdate,
    mustUpdate,
    bannerVisible,
    updating,
    preloadFailedMessage,
    updateNotice,
    dismissBanner,
    clearUpdateNotice,
    clearPreloadFailedMessage,
    applyUpdate,
  } = useAppVersion();

  const isWorkspace = scene === 'workspace';
  const actionLabel = isWorkspace ? '保存并更新' : '立即更新';
  const loadingLabel = isWorkspace ? '正在保存…' : '正在更新…';
  const [consentedStreaming, setConsentedStreaming] = useState(false);

  useEffect(() => {
    setConsentedStreaming(false);
  }, [latestInfo?.buildId]);

  const handleDismissNotice = () => {
    setConsentedStreaming(false);
    clearUpdateNotice();
  };

  const handleConfirmNoticeAction = () => {
    if (!updateNotice || updateNotice.kind === 'hard_blocked') return;
    const nextAllowStreaming = consentedStreaming || updateNotice.kind === 'streaming';
    if (nextAllowStreaming) setConsentedStreaming(true);
    void applyUpdate({
      allowWhileStreaming: nextAllowStreaming,
      allowLocalFallback:
        updateNotice.kind === 'save_failed' || updateNotice.kind === 'conflict',
    });
  };

  if ((!hasUpdate || !latestInfo || (!bannerVisible && !updateNotice)) && preloadFailedMessage) {
    return (
      <div role="alert" className={`update-float ${isWorkspace ? 'workspace-offset' : ''}`}>
        <div className="update-card warn">
          <div className="update-icon warn">
            <AlertTriangle size={16} />
          </div>
          <div className="update-body">
            <strong>页面模块需要刷新</strong>
            <p>{preloadFailedMessage}</p>
            <div className="update-actions">
              <button type="button" className="update-later" disabled={updating} onClick={clearPreloadFailedMessage}>
                稍后
              </button>
              <button type="button" className="update-now" disabled={updating} onClick={() => void applyUpdate()}>
                {updating ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                <span>{updating ? loadingLabel : isWorkspace ? '保存并刷新' : '刷新页面'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!hasUpdate || !latestInfo || (!bannerVisible && !updateNotice)) {
    return null;
  }

  const sameVersionHotfix = latestInfo.displayVersion === displayVersion;
  const title = mustUpdate
    ? `有重要版本更新（${latestInfo.displayVersion}）`
    : sameVersionHotfix
      ? '玄机万构有新优化'
      : `有新版本（${latestInfo.displayVersion}）`;
  const subtitle = latestInfo.releaseNotes
    ? latestInfo.releaseNotes
    : mustUpdate
      ? '当前页面低于建议兼容版本，建议保存后更新；若正在忙也可点「稍后」，右上角头像菜单会保留更新入口。'
      : isWorkspace
        ? '不着急，做完手头编辑再更；点更新前会先安全保存，刷新后自动回到当前位置。'
        : '你可随时选择立即更新，或点「稍后」继续当前工作。';

  return (
    <div
      role={mustUpdate ? 'alert' : 'status'}
      aria-live="polite"
      className={`update-float ${isWorkspace ? 'workspace-offset' : ''}`}
    >
      <div className={`update-card ${mustUpdate ? 'warn' : ''}`}>
        <div className={`update-icon ${mustUpdate ? 'warn' : ''}`}>
          {mustUpdate ? <AlertTriangle size={16} /> : <Sparkles size={16} />}
        </div>
        <div className="update-body">
          <strong>{title}</strong>
          <p>{subtitle}</p>
          {updateNotice ? (
            <div className="update-guard-box">
              <p>{updateNotice.message}</p>
              <div className="update-actions">
                <button type="button" className="update-later" disabled={updating} onClick={handleDismissNotice}>
                  {updateNotice.kind === 'streaming'
                    ? '先等它完成'
                    : updateNotice.kind === 'hard_blocked'
                      ? '知道了'
                      : '暂不更新'}
                </button>
                {updateNotice.kind !== 'hard_blocked' && (
                  <button
                    type="button"
                    className="update-now warn"
                    disabled={updating}
                    onClick={handleConfirmNoticeAction}
                  >
                    {updateNotice.kind === 'streaming'
                      ? '中断并更新'
                      : updateNotice.kind === 'conflict'
                        ? '仍要刷新'
                        : '继续更新'}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="update-actions">
              <button type="button" className="update-later" disabled={updating} onClick={dismissBanner}>
                稍后
              </button>
              <button type="button" className="update-now" disabled={updating} onClick={() => void applyUpdate()}>
                {updating ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                <span>{updating ? loadingLabel : actionLabel}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
