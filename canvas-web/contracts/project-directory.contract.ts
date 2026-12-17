// 玄机万构画布前端本地项目目录契约（纯前端 Zod 类型校验，零服务端实现复制）
import { z } from 'zod'

export const PROJECT_DIRECTORY_ASSET_KIND = 'projectFsState' as const
export const PROJECT_DIRECTORY_ASSET_NAME = 'Project Tree' as const
export const PROJECT_DIRECTORY_ROOT_NAME = '项目' as const
export const PROJECT_DIRECTORY_MAX_NODES = 5000
export const PROJECT_DIRECTORY_MAX_DEPTH = 32
export const PROJECT_DIRECTORY_MAX_FOLDER_NAME_LENGTH = 120
export const PROJECT_DIRECTORY_MAX_PROJECT_NAME_LENGTH = 200

const idField = z.string().trim().min(1).max(200)
const tsField = z.number().finite().nonnegative()

export const ProjectDirectoryFolderNodeSchema = z.object({
  id: idField,
  kind: z.literal('folder'),
  parentId: idField.nullable(),
  name: z.string().trim().min(1).max(PROJECT_DIRECTORY_MAX_FOLDER_NAME_LENGTH),
  createdAt: tsField,
  updatedAt: tsField,
})

export const ProjectDirectoryProjectNodeSchema = z.object({
  id: idField,
  kind: z.literal('project'),
  parentId: idField,
  name: z.string().trim().min(1).max(PROJECT_DIRECTORY_MAX_PROJECT_NAME_LENGTH),
  projectId: idField,
  createdAt: tsField,
  updatedAt: tsField,
})

export const ProjectDirectoryNodeSchema = z.discriminatedUnion('kind', [
  ProjectDirectoryFolderNodeSchema,
  ProjectDirectoryProjectNodeSchema,
])

export type ProjectDirectoryFolderNode = z.infer<typeof ProjectDirectoryFolderNodeSchema>
export type ProjectDirectoryProjectNode = z.infer<typeof ProjectDirectoryProjectNodeSchema>
export type ProjectDirectoryNode = z.infer<typeof ProjectDirectoryNodeSchema>

export const ProjectDirectoryStateSchema = z.object({
  version: z.literal(1),
  rootId: idField,
  nodes: z.record(z.string(), ProjectDirectoryNodeSchema),
})

export type ProjectDirectoryState = z.infer<typeof ProjectDirectoryStateSchema>

export const ProjectDirectoryAssetDataSchema = z.object({
  kind: z.literal(PROJECT_DIRECTORY_ASSET_KIND),
  state: ProjectDirectoryStateSchema,
})

export type ProjectDirectoryAssetData = z.infer<typeof ProjectDirectoryAssetDataSchema>

export const ProjectDirectorySnapshotSchema = z.object({
  state: ProjectDirectoryStateSchema,
  revision: z.number().int().nonnegative().nullable(),
  updatedAt: z.string().nullable(),
})

export type ProjectDirectorySnapshot = z.infer<typeof ProjectDirectorySnapshotSchema>

export const SaveProjectDirectoryRequestSchema = z.object({
  state: ProjectDirectoryStateSchema,
  expectedRevision: z.number().int().nonnegative().nullable().optional(),
})

export type SaveProjectDirectoryRequest = z.infer<typeof SaveProjectDirectoryRequestSchema>

export function createDefaultProjectDirectoryState(timestamp = Date.now()): ProjectDirectoryState {
  const rootId = 'root'
  return {
    version: 1,
    rootId,
    nodes: {
      [rootId]: {
        id: rootId,
        kind: 'folder',
        parentId: null,
        name: PROJECT_DIRECTORY_ROOT_NAME,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    },
  }
}

export function parseProjectDirectoryState(value: unknown): ProjectDirectoryState {
  return ProjectDirectoryStateSchema.parse(value)
}

export function parseProjectDirectoryAssetData(value: unknown): ProjectDirectoryAssetData {
  return ProjectDirectoryAssetDataSchema.parse(value)
}

export function buildProjectDirectoryAssetData(state: ProjectDirectoryState): ProjectDirectoryAssetData {
  return { kind: PROJECT_DIRECTORY_ASSET_KIND, state: parseProjectDirectoryState(state) }
}
