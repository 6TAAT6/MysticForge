export type RecognitionPoint = Readonly<{ x: number; y: number }>

export type RecognizedObject = Readonly<{
  label: string
  score: number
  bounds: Readonly<{ x: number; y: number; width: number; height: number }>
}>

export type RecognizedElementMask = Readonly<{
  point: RecognitionPoint
  label: string
  score: number
  bounds: Readonly<{ x: number; y: number; width: number; height: number }>
  foregroundMaskBlob: Blob
  overlayBlob: Blob
}>

const LOCAL_VISION_UNAVAILABLE_MSG = '当前同源安全环境未启用外部视觉识别模型，请使用画笔蒙版或文字描述进行局部编辑'

export function preloadElementSegmentation(): Promise<void> {
  return Promise.reject(new Error(LOCAL_VISION_UNAVAILABLE_MSG))
}

export function findRecognizedObjectAtPoint(
  objects: readonly RecognizedObject[],
  point: RecognitionPoint,
): RecognizedObject | null {
  return (
    objects
      .filter((object) => {
        const { x, y, width, height } = object.bounds
        return point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height
      })
      .sort((left, right) => {
        const leftArea = left.bounds.width * left.bounds.height
        const rightArea = right.bounds.width * right.bounds.height
        return right.score - left.score || leftArea - rightArea
      })[0] ?? null
  )
}

export async function detectObjectsInImage(_image: HTMLImageElement): Promise<RecognizedObject[]> {
  throw new Error(LOCAL_VISION_UNAVAILABLE_MSG)
}

export async function recognizeElementAtPoint(_input: {
  image: HTMLImageElement
  point: RecognitionPoint
  detectedObjects: readonly RecognizedObject[]
}): Promise<RecognizedElementMask> {
  throw new Error(LOCAL_VISION_UNAVAILABLE_MSG)
}
