import { FEEDBACK_PICTURE_MAX_BYTES, FEEDBACK_PICTURE_MAX_WIDTH } from '#shared/schemas/feedback'

export const WIDER_THAN_TAB = 'That was more than this tab. Choose this tab.'
export const SURFACE_UNKNOWN = 'Your browser does not say what was captured, so the picture was thrown away. Use "Choose a picture" instead.'
export const CAPTURE_FAILED = 'The picture could not be taken. Use "Choose a picture" instead.'
export const PICTURE_UNREADABLE = 'That file could not be read as a picture.'
export const PICTURE_TOO_BIG = 'That picture could not be made small enough to send.'

export interface CoverBox { id: number; x: number; y: number; w: number; h: number }
export interface NumberMark { id: number; n: number; x: number; y: number }
export interface PictureMarks { boxes: CoverBox[]; numbers: NumberMark[] }

export function canCapturePage(nav: Navigator | undefined = typeof navigator === 'undefined' ? undefined : navigator): boolean {
  if ((nav as { userAgentData?: { mobile?: boolean } } | undefined)?.userAgentData?.mobile) return false
  return typeof nav?.mediaDevices?.getDisplayMedia === 'function'
}

export function canvasOf(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = width
  c.height = height
  return c
}

function scaledCanvas(source: CanvasImageSource, width: number, height: number, maxWidth = FEEDBACK_PICTURE_MAX_WIDTH): HTMLCanvasElement {
  const scale = Math.min(1, maxWidth / width)
  const c = canvasOf(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
  const ctx = c.getContext('2d')!
  // why(invariant): JPEG has no transparency; without a ground a see-through picture turns black.
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, c.width, c.height)
  ctx.drawImage(source, 0, 0, c.width, c.height)
  return c
}

async function grabFrame(stream: MediaStream): Promise<HTMLCanvasElement> {
  const video = document.createElement('video')
  video.muted = true
  video.srcObject = stream
  try {
    await video.play()
    await new Promise<void>((resolve) => {
      const withFrames = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => void }
      // why(invariant): two frames, so the drawer that was just hidden is not in the one kept.
      if (withFrames.requestVideoFrameCallback) withFrames.requestVideoFrameCallback(() => withFrames.requestVideoFrameCallback!(() => resolve()))
      else setTimeout(resolve, 300)
      setTimeout(resolve, 1500)
    })
    if (!video.videoWidth) throw new Error('no frame')
    return scaledCanvas(video, video.videoWidth, video.videoHeight)
  } finally {
    video.srcObject = null
  }
}

export type Capture =
  | { ok: true; canvas: HTMLCanvasElement }
  | { ok: false; problem: string | null }

export async function takePagePicture(grab: (stream: MediaStream) => Promise<HTMLCanvasElement> = grabFrame): Promise<Capture> {
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'browser' },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
    } as DisplayMediaStreamOptions)
  } catch (e) {
    return { ok: false, problem: (e as Error)?.name === 'NotAllowedError' ? null : CAPTURE_FAILED }
  }
  const stop = () => stream.getTracks().forEach((t) => t.stop())
  try {
    const surface = (stream.getVideoTracks()[0]?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface
    if (surface !== 'browser') return { ok: false, problem: surface ? WIDER_THAN_TAB : SURFACE_UNKNOWN }
    const canvas = await grab(stream)
    return { ok: true, canvas }
  } catch {
    return { ok: false, problem: CAPTURE_FAILED }
  } finally {
    stop()
  }
}

export async function loadPictureFile(file: Blob): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(file)
  try {
    return scaledCanvas(bitmap, bitmap.width, bitmap.height)
  } finally {
    bitmap.close()
  }
}

export function drawMarked(target: HTMLCanvasElement, base: CanvasImageSource, marks: PictureMarks): void {
  const ctx = target.getContext('2d')!
  ctx.drawImage(base, 0, 0, target.width, target.height)
  ctx.fillStyle = 'black'
  for (const b of marks.boxes) {
    // why(security): whole pixels, outwards, so no edge pixel is left half covered.
    const x = Math.floor(b.x)
    const y = Math.floor(b.y)
    ctx.fillRect(x, y, Math.ceil(b.x + b.w) - x, Math.ceil(b.y + b.h) - y)
  }
  const r = numberRadius(target.width)
  ctx.font = `bold ${Math.round(r * 1.2)}px sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  for (const m of marks.numbers) {
    ctx.fillStyle = 'rebeccapurple'
    ctx.beginPath()
    ctx.arc(m.x, m.y, r, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = 'white'
    ctx.fillText(String(m.n), m.x, m.y)
  }
}

export const numberRadius = (width: number): number => Math.max(9, Math.round(width / 60))

const toJpeg = (c: HTMLCanvasElement, quality: number): Promise<Blob> =>
  new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error(PICTURE_TOO_BIG))), 'image/jpeg', quality))

const QUALITIES = [0.9, 0.8, 0.7, 0.55]

export async function exportPicture(base: HTMLCanvasElement, marks: PictureMarks): Promise<Blob> {
  // why(security): the marks are drawn into a new canvas and only that is encoded; a file's metadata goes with the re-encoding.
  let canvas = canvasOf(base.width, base.height)
  drawMarked(canvas, base, marks)
  for (;;) {
    for (const q of QUALITIES) {
      const blob = await toJpeg(canvas, q)
      if (blob.size < FEEDBACK_PICTURE_MAX_BYTES) return blob
    }
    if (canvas.width <= 200) throw new Error(PICTURE_TOO_BIG)
    canvas = scaledCanvas(canvas, canvas.width, canvas.height, Math.round(canvas.width * 0.8))
  }
}

export async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}
