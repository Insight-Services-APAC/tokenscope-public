import { z } from 'zod'

export const OID_PARAM = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, 'parent is not a valid directory id')
