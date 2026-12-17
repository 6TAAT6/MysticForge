import { useState } from 'react'

const noticeKey = 'drama-studio:release-notice:20261029-v2.4.0'
const noticeUntil = Date.parse('2026-11-05T00:00:00+08:00')

export function ReleaseNotice() {
  const [visible, setVisible] = useState(() => Date.now() < noticeUntil && !localStorage.getItem(noticeKey))
  const dismiss = () => { localStorage.setItem(noticeKey, 'read'); setVisible(false) }
  if (!visible) return null
  return <div className="update-banner" role="note" aria-label="工具更新提示">
    <ol>
      <li>优化旧对话模型入口恢复。</li>
      <li>修复 Agent 选择与稿件保存绑定。</li>
      <li>优化复制入口及维护结束后的自动刷新。</li>
    </ol>
    <button className="text-button" onClick={dismiss}>知道了</button>
  </div>
}
