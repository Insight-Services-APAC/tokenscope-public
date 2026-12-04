import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export const PUBLIC_SNAPSHOT = !existsSync(resolve(__dirname, '../../../tools/publish'))
