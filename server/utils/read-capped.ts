// why(security): count bytes as they arrive and stop at the limit; a chunked body must not be read whole.
export async function readCapped(res: Response, limit: number): Promise<Buffer | null> {
  if (Number(res.headers.get('content-length') ?? '0') > limit) {
    await res.body?.cancel().catch(() => {})
    return null
  }
  const reader = res.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks)
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
}
