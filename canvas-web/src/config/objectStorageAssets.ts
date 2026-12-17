export type WebObjectStorageProvider = 'tos' | 'r2'

type ObjectStoragePublicBases = Record<WebObjectStorageProvider, string>

export function buildObjectStorageAssetUrl(input: {
  provider: WebObjectStorageProvider
  publicBases: ObjectStoragePublicBases
  key: string
}): string {
  const base = input.publicBases[input.provider]?.trim().replace(/\/+$/, '') || ''
  const key = input.key.trim().replace(/^\/+/, '')
  if (!base || !key) return ''
  return `${base}/${key}`
}

export const OBJECT_STORAGE_PROVIDER: WebObjectStorageProvider = 'tos'

export const OBJECT_STORAGE_PUBLIC_BASES: ObjectStoragePublicBases = {
  tos: '',
  r2: '',
}

export const OBJECT_STORAGE_HOSTS = new Set<string>()

/** 玄机万构纯同源部署不引用外部对象存储，静态回退返回空串，绝不误拼个人媒体接口导致 404 */
export function hostedAssetUrl(_key: string): string {
  return ''
}
