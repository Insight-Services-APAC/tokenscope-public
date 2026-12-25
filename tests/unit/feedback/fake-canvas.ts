import { vi } from 'vitest'

// why(invariant): happy-dom has no canvas; this one keeps a colour per pixel, so a test can read what an export holds.
export interface Pixels { w: number; h: number; px: string[] }

const buffers = new WeakMap<HTMLCanvasElement, Pixels>()

function buffer(c: HTMLCanvasElement): Pixels {
  let b = buffers.get(c)
  if (!b || b.w !== c.width || b.h !== c.height) {
    b = { w: c.width, h: c.height, px: Array.from({ length: c.width * c.height }, () => 'empty') }
    buffers.set(c, b)
  }
  return b
}

export function paint(c: HTMLCanvasElement, colour: string): void {
  buffer(c).px.fill(colour)
}

function contextOf(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = {
    fillStyle: '',
    font: '',
    textAlign: '',
    textBaseline: '',
    fillRect(x: number, y: number, w: number, h: number) {
      const b = buffer(canvas)
      for (let j = Math.max(0, y); j < Math.min(b.h, y + h); j++)
        for (let i = Math.max(0, x); i < Math.min(b.w, x + w); i++) b.px[j * b.w + i] = String(ctx.fillStyle)
    },
    drawImage(source: HTMLCanvasElement, x: number, y: number, w: number, h: number) {
      const from = buffer(source)
      const b = buffer(canvas)
      for (let j = 0; j < h; j++)
        for (let i = 0; i < w; i++) b.px[(y + j) * b.w + x + i] = from.px[Math.floor((j * from.h) / h) * from.w + Math.floor((i * from.w) / w)]!
    },
    beginPath() {},
    arc() {},
    fill() {},
    fillText: vi.fn(),
  }
  return ctx as unknown as CanvasRenderingContext2D
}

export function fakeCanvas(sizeOf: (width: number, quality: number) => number = () => 0) {
  const get = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return contextOf(this)
  } as never)
  const blob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb: BlobCallback, type?: string, q?: number) {
    const json = JSON.stringify(buffer(this))
    const size = sizeOf(this.width, q ?? 1)
    cb(new Blob([size > json.length ? json.padEnd(size, ' ') : json], { type }))
  })
  return () => {
    get.mockRestore()
    blob.mockRestore()
  }
}

export const read = async (blob: Blob): Promise<Pixels> => JSON.parse(await blob.text()) as Pixels
