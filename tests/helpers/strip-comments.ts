function isSchemeSlashes(src: string, i: number): boolean {
  return i > 0 && src[i - 1] === ':'
}

const REPLACEMENT = ' '

export function stripComments(src: string): string {
  let out = ''
  let i = 0
  const n = src.length

  while (i < n) {
    if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2)
      out += REPLACEMENT
      i = end === -1 ? n : end + 2
      continue
    }
    if (src.startsWith('<!--', i)) {
      const a = src.indexOf('-->', i + 4)
      const b = src.indexOf('--!>', i + 4)
      let end: number
      if (a === -1 && b === -1) end = -1
      else if (a === -1) end = b + 4
      else if (b === -1) end = a + 3
      else end = a < b ? a + 3 : b + 4
      out += REPLACEMENT
      i = end === -1 ? n : end
      continue
    }
    if (src.startsWith('//', i) && !isSchemeSlashes(src, i)) {
      const end = src.indexOf('\n', i + 2)
      out += REPLACEMENT
      i = end === -1 ? n : end
      continue
    }
    out += src[i]
    i += 1
  }
  return out
}
