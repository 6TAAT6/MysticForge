import { ActionIcon, Menu } from '@mantine/core'
import {
  IconDotsVertical,
  IconDownload,
  IconUpload,
} from '@tabler/icons-react'
import { $ } from '../canvas/i18n'

export type CanvasShareTransferMenuProps = Readonly<{
  onPublish?: () => void
  onCopyShareLink?: () => void
  onExportCanvas: () => void
  onImportCanvas: () => void
  onExportWorkflow: () => void
  onImportWorkflow: () => void
}>

export function CanvasShareTransferMenu({
  onExportCanvas,
  onImportCanvas,
  onExportWorkflow,
  onImportWorkflow,
}: CanvasShareTransferMenuProps) {
  return (
    <Menu
      className="app-share-transfer-menu"
      position="bottom-end"
      shadow="md"
      width={216}
      withArrow
      zIndex={400}
    >
      <Menu.Target>
        <ActionIcon
          className="app-publish-action"
          size={30}
          variant="subtle"
          aria-label="画布导入与导出"
          title="画布导入与导出"
        >
          <IconDotsVertical className="app-publish-icon" size={16} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown className="app-share-transfer-menu__dropdown">
        <Menu.Label className="app-share-transfer-menu__label">画布文件</Menu.Label>
        <Menu.Item
          className="app-canvas-export-item"
          leftSection={<IconDownload className="app-share-transfer-menu__item-icon" size={14} />}
          onClick={onExportCanvas}
        >
          {$('导出 JSON')}
        </Menu.Item>
        <Menu.Item
          className="app-canvas-import-item"
          leftSection={<IconUpload className="app-share-transfer-menu__item-icon" size={14} />}
          onClick={onImportCanvas}
        >
          {$('导入 JSON')}
        </Menu.Item>
        <Menu.Divider className="app-workflow-transfer-divider" />
        <Menu.Label className="app-share-transfer-menu__label">工作流</Menu.Label>
        <Menu.Item
          className="app-workflow-export-item"
          leftSection={<IconDownload className="app-share-transfer-menu__item-icon" size={14} />}
          onClick={onExportWorkflow}
        >
          导出选中工作流
        </Menu.Item>
        <Menu.Item
          className="app-workflow-import-item"
          leftSection={<IconUpload className="app-share-transfer-menu__item-icon" size={14} />}
          onClick={onImportWorkflow}
        >
          插入工作流
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  )
}
