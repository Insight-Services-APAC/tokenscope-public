import { createHmac } from 'node:crypto'
import { getHmacKey } from '../auth/hmac'

const PURPOSE = 'tokenscope:person-match:v1'

export function normaliseEmailForKey(email: string): string {
  return email.trim().toLowerCase()
}

// why(security): a plain hash of an email can be tested against a list of known emails; keying it with a secret held outside the database means a copy of the data alone cannot.
export function emailKey(email: string, secret: Buffer = getHmacKey()): string {
  const purposeKey = createHmac('sha256', secret).update(PURPOSE).digest()
  return createHmac('sha256', purposeKey).update(normaliseEmailForKey(email)).digest('hex')
}
