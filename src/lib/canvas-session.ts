/**
 * 退出登录、401 会话失效或跨标签换号时，清理画布引擎在浏览器侧缓存的本地状态，防止串号残留。
 */

const CANVAS_STORAGE_PREFIXES = [
  'canvas_',
  'studio_',
  'infinite_canvas_',
  'infinite-canvas:',
  'open-ai-canvas:',
  'canvas-project-chapters:',
  'beeftv',
  'smart_canvas_',
  'last_canvas_',
  'api_settings_',
  'comfyui_',
  'asset_manager_',
  'mystic_canvas_',
  'tap_user',
  'tap_token',
  'tapcanvas_',
  'tapcanvas:',
  'tapcanvas-',
  'tapcanvas.',
];

const USER_SCOPED_DRAFT_PREFIXES = [
  'mysticforge_canvas_401_draft:',
  'mysticforge_script_doc_draft:',
  'mysticforge_notes_draft:',
];

export function clearCanvasBrowserState(options?: { preserveDraftForUserId?: string }): void {
  const preserveUserId = options?.preserveDraftForUserId ?? '';
  const stores: (Storage | null)[] = [
    typeof localStorage !== 'undefined' ? localStorage : null,
    typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  ];
  for (const store of stores) {
    if (!store) continue;
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (!k) continue;
        if (CANVAS_STORAGE_PREFIXES.some((prefix) => k.startsWith(prefix))) {
          keysToRemove.push(k);
          continue;
        }
        const matchedDraftPrefix = USER_SCOPED_DRAFT_PREFIXES.find((prefix) => k.startsWith(prefix));
        if (matchedDraftPrefix && (!preserveUserId || !k.startsWith(`${matchedDraftPrefix}${preserveUserId}:`))) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) store.removeItem(k);
    } catch {
      // 忽略浏览器存储受限环境
    }
  }
}
