import { randomBytes } from 'node:crypto'

// why(invariant): Vite writes a chunk's preload list after hashing its name, so only a per-build id in every script name keeps a year-long immutable copy from going stale.
export function newBuildTag(): string {
  return randomBytes(4).toString('hex')
}

export function clientScriptFileNames(buildAssetsDir: string, tag: string): { chunkFileNames: string; entryFileNames: string } {
  // why(invariant): the tag is hex only, so it can never add a path separator or a placeholder to the name.
  if (!/^[0-9a-f]{8}$/.test(tag)) throw new Error(`build tag must be 8 hex characters, got ${JSON.stringify(tag)}`)
  const dir = buildAssetsDir.replace(/^\/+/, '').replace(/\/+$/, '')
  const name = `${dir ? `${dir}/` : ''}[hash]-${tag}.js`
  return { chunkFileNames: name, entryFileNames: name }
}
