/// <reference lib="webworker" />

import type {
  ElementRecognitionWorkerRequest,
  ElementRecognitionWorkerResponse,
} from './elementRecognitionWorkerProtocol'

const scope = self as unknown as DedicatedWorkerGlobalScope
const UNAVAILABLE_MSG = '当前同源安全环境未启用外部视觉识别模型，请使用画笔蒙版或文字描述进行局部编辑'

function post(response: ElementRecognitionWorkerResponse): void {
  scope.postMessage(response)
}

scope.onmessage = (event: MessageEvent<ElementRecognitionWorkerRequest>) => {
  const request = event.data
  if (!request) return
  if (request.type === 'preload') {
    post({ type: 'preload-error', requestId: request.requestId, message: UNAVAILABLE_MSG })
    return
  }
  post({ type: 'segment-error', requestId: request.requestId, message: UNAVAILABLE_MSG })
}
