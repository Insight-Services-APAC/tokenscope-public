export const ALREADY_RUNNING_TYPE = 'worker-already-running'

export function classifyDispatchResponse(status, bodyText) {
  if (status >= 200 && status < 300) return { exitCode: 0, skipped: false }
  if (status === 409 && isAlreadyRunning(bodyText)) return { exitCode: 0, skipped: true }
  return { exitCode: 1, skipped: false }
}

function isAlreadyRunningType(type) {
  if (typeof type !== 'string') return false
  return type.slice(type.lastIndexOf('/') + 1) === ALREADY_RUNNING_TYPE
}

const RAW_TEXT_PATTERN = new RegExp(`/${ALREADY_RUNNING_TYPE}(?![\\w-])`)

function isAlreadyRunning(bodyText) {
  if (typeof bodyText !== 'string' || bodyText === '') return false
  try {
    const parsed = JSON.parse(bodyText)
    const type = parsed?.data?.type ?? parsed?.type
    if (typeof type === 'string') return isAlreadyRunningType(type)
  } catch {
    // Not JSON, or not the shape we expect — fall through to the text check.
  }
  return RAW_TEXT_PATTERN.test(bodyText)
}
