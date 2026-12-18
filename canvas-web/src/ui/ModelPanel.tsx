import React from 'react'
import { ActionIcon, Button, Group, PasswordInput, Stack, Switch, Text, Title, Transition } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconRestore } from '@tabler/icons-react'
import { useUIStore } from './uiStore'
import { calculateSafeMaxHeight } from './utils/panelPosition'
import { PanelCard } from './PanelCard'
import { stopPanelWheelPropagation } from './utils/panelWheel'

const normalizeApiKey = (value: string): string => String(value || '').trim()

export default function ModelPanel(): JSX.Element | null {
  const active = useUIStore((s) => s.activePanel)
  const setActivePanel = useUIStore((s) => s.setActivePanel)
  const anchorY = useUIStore((s) => s.panelAnchorY)
  const mounted = active === 'models'

  const [saving, setSaving] = React.useState(false)
  const storedApiKey = useUIStore((s) => s.publicApiKey)
  const setStoredApiKey = useUIStore((s) => s.setPublicApiKey)
  const setStoredVendorCandidates = useUIStore((s) => s.setPublicVendorCandidates)

  const [enabled, setEnabled] = React.useState(true)
  const [apiKey, setApiKey] = React.useState('')
  const [apiKeyVisible, setApiKeyVisible] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!mounted) return
    setEnabled(true)
    setApiKey(storedApiKey || '')
    setError(null)
  }, [mounted, storedApiKey])

  const handleSave = React.useCallback(async () => {
    setSaving(true)
    setError(null)
    try {
      if (enabled) {
        const normalizedKey = normalizeApiKey(apiKey)
        if (!normalizedKey) throw new Error('请填写 API Key')
        setStoredApiKey(normalizedKey)
        setStoredVendorCandidates([])
      } else {
        setStoredApiKey('')
        setStoredVendorCandidates([])
      }

      notifications.show({ title: '已保存', message: '自备密钥已更新', color: 'teal' })
      setActivePanel(null)
    } catch (err: any) {
      const msg = err?.message || '保存失败'
      setError(msg)
      notifications.show({ title: '保存失败', message: msg, color: 'red' })
    } finally {
      setSaving(false)
    }
  }, [apiKey, enabled, setActivePanel, setStoredApiKey, setStoredVendorCandidates])

  if (!mounted) return null

  const maxHeight = calculateSafeMaxHeight(anchorY, 120)

  return (
    <div className="tc-model-panel-anchor" style={{ position: 'fixed', left: 88, top: anchorY ? Math.max(60, anchorY - 120) : 140, zIndex: 200 }} data-ux-panel>
      <Transition mounted={mounted} transition="pop" duration={140} timingFunction="ease">
        {(styles) => (
          <div className="tc-model-panel-transition" style={styles}>
            <PanelCard
              className="glass"
              style={{
                width: 312,
                maxHeight: `${maxHeight}px`,
                minHeight: 0,
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                transformOrigin: 'left center',
              }}
              onWheelCapture={stopPanelWheelPropagation}
              data-ux-panel
            >
              <div className="tc-model-panel-arrow panel-arrow" />
              <div className="tc-model-panel-body" style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
                <Group className="tc-model-panel-header" justify="space-between" align="center" wrap="nowrap" mb={10}>
                  <Title className="tc-model-panel-title" order={6}>
                    自备 API 密钥
                  </Title>
                  <ActionIcon
                    className="tc-model-panel-close"
                    size="sm"
                    variant="subtle"
                    aria-label="关闭"
                    onClick={() => setActivePanel(null)}
                  >
                    ×
                  </ActionIcon>
                </Group>

                <Stack className="tc-model-panel-form" gap="sm">
                  <Switch
                    className="tc-model-panel-enabled"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.currentTarget.checked)}
                    label="启用自备密钥（免扣积分）"
                  />

                  <PasswordInput
                    className="tc-model-panel-apikey"
                    placeholder="输入个人 API Key"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.currentTarget.value)}
                    visible={apiKeyVisible}
                    onVisibilityChange={setApiKeyVisible}
                    disabled={saving || !enabled}
                  />

                  {error && (
                    <Text className="tc-model-panel-error" size="xs" c="red">
                      {error}
                    </Text>
                  )}

                  <Group className="tc-model-panel-actions" justify="space-between" gap="xs">
                    <Button
                      className="tc-model-panel-reset-host"
                      size="xs"
                      variant="subtle"
                      leftSection={<IconRestore size={14} />}
                      onClick={() => setApiKey('')}
                      disabled={saving}
                    >
                      清空
                    </Button>
                    <Button
                      className="tc-model-panel-save"
                      size="xs"
                      onClick={handleSave}
                      loading={saving}
                    >
                      保存
                    </Button>
                  </Group>
                </Stack>
              </div>
            </PanelCard>
          </div>
        )}
      </Transition>
    </div>
  )
}
