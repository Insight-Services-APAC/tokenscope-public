import { FEEDBACK_PICTURE_MAX_BYTES, type FeedbackCreateInput } from '../../shared/schemas/feedback'

type PictureInput = NonNullable<FeedbackCreateInput['picture']>

function sniff(b: Buffer): PictureInput['type'] | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

export type PictureResult = { bytes: Buffer } | { refused: string }

export function readPicture(p: PictureInput): PictureResult {
  const bytes = Buffer.from(p.base64, 'base64')
  // why(security): Buffer.from skips what is not base64, so only text that encodes back to itself is taken.
  if (bytes.toString('base64') !== p.base64) return { refused: 'The picture could not be read.' }
  if (bytes.length > FEEDBACK_PICTURE_MAX_BYTES) return { refused: 'The picture is larger than 1 MB.' }
  if (sniff(bytes) !== p.type) return { refused: 'The picture is not a JPEG or WebP picture.' }
  return { bytes }
}
