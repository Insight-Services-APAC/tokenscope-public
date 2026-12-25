// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeCanvas, paint, read } from './fake-canvas'
import {
  canCapturePage,
  canvasOf,
  exportPicture,
  takePagePicture,
  CAPTURE_FAILED,
  SURFACE_UNKNOWN,
  WIDER_THAN_TAB,
} from '../../../app/utils/feedback-picture'
import { issueHandover } from '../../../app/utils/feedback-issue'
import { feedbackPageName, feedbackPagePath } from '../../../app/utils/feedback-page'
import { FEEDBACK_PICTURE_MAX_BYTES, FEEDBACK_TEXT_MAX } from '../../../shared/schemas/feedback'

let restore: (() => void) | undefined
afterEach(() => {
  restore?.()
  vi.unstubAllGlobals()
})

describe('the export', () => {
  it('has only solid pixels under a box, and the picture elsewhere', async () => {
    restore = fakeCanvas()
    const base = canvasOf(20, 10)
    paint(base, 'secret')
    const out = await read(await exportPicture(base, { boxes: [{ id: 1, x: 2.4, y: 1.6, w: 5.2, h: 3 }], numbers: [] }))
    for (let y = 0; y < 10; y++)
      for (let x = 0; x < 20; x++) {
        const covered = x >= 2 && x < 8 && y >= 1 && y < 5
        expect(out.px[y * 20 + x], `${x},${y}`).toBe(covered ? 'black' : 'secret')
      }
  })

  it('steps quality, then size, down until it is under the limit', async () => {
    const tried: Array<[number, number]> = []
    restore = fakeCanvas((width, q) => {
      tried.push([width, q])
      return width > 1100 ? FEEDBACK_PICTURE_MAX_BYTES : 100
    })
    const blob = await exportPicture(canvasOf(1600, 2), { boxes: [], numbers: [] })
    expect(blob.size).toBeLessThan(FEEDBACK_PICTURE_MAX_BYTES)
    expect(blob.type).toBe('image/jpeg')
    expect(tried.filter(([w]) => w === 1600).map(([, q]) => q)).toEqual([0.9, 0.8, 0.7, 0.55])
    expect(tried.at(-1)![0]).toBe(1024)
  })
})

function capture(surface: string | undefined) {
  const stop = vi.fn()
  const track = { stop, getSettings: () => (surface ? { displaySurface: surface } : {}) }
  const getDisplayMedia = vi.fn(async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }))
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })
  return { stop, getDisplayMedia }
}

describe('taking a picture of the page', () => {
  it('keeps one frame of a tab and stops the capture', async () => {
    const { stop } = capture('browser')
    const canvas = {} as HTMLCanvasElement
    await expect(takePagePicture(async () => canvas)).resolves.toEqual({ ok: true, canvas })
    expect(stop).toHaveBeenCalled()
  })

  it.each([
    ['window', WIDER_THAN_TAB],
    ['monitor', WIDER_THAN_TAB],
    [undefined, SURFACE_UNKNOWN],
  ])('throws away a %s capture without reading a frame, and stops it', async (surface, problem) => {
    const { stop } = capture(surface)
    const grab = vi.fn(async () => ({}) as HTMLCanvasElement)
    await expect(takePagePicture(grab)).resolves.toEqual({ ok: false, problem })
    expect(grab).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalled()
  })

  it('stops the capture when reading the frame fails', async () => {
    const { stop } = capture('browser')
    await expect(takePagePicture(async () => Promise.reject(new Error('x')))).resolves.toEqual({ ok: false, problem: CAPTURE_FAILED })
    expect(stop).toHaveBeenCalled()
  })

  it('says nothing when the person cancels, and is not offered where it does not exist', async () => {
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: async () => Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' })) } })
    await expect(takePagePicture()).resolves.toEqual({ ok: false, problem: null })
    expect(canCapturePage({} as Navigator)).toBe(false)
  })
})

describe('the GitHub address', () => {
  const repo = 'https://github.com/example-org/tokenscope-feedback'

  it('carries title and body while the address stays within 6,000 characters', () => {
    const h = issueHandover(repo, 'A & B', 'line one\nline two')
    expect(h.copy).toBeNull()
    expect(h.url).toBe(`${repo}/issues/new?title=A%20%26%20B&body=line%20one%0Aline%20two`)
    const room = 6000 - issueHandover(repo, 't', 'x').url.length + 1
    expect(issueHandover(repo, 't', 'x'.repeat(room)).copy).toBeNull()
    expect(issueHandover(repo, 't', 'x'.repeat(room + 1)).copy).not.toBeNull()
  })

  it('sends a full-length Hindi text by the clipboard, with the title only in the address', () => {
    const body = 'क'.repeat(FEEDBACK_TEXT_MAX)
    const h = issueHandover(repo, 'शीर्षक', body)
    expect(h.copy).toBe(body)
    expect(h.url).toBe(`${repo}/issues/new?title=${encodeURIComponent('शीर्षक')}`)
  })
})

describe('the page that is sent', () => {
  it('has a name, and a path without query or fragment', () => {
    expect(feedbackPageName('/usage')).toBe('My usage')
    expect(feedbackPageName('/projects/HBR-2041')).toBe('Project page')
    expect(feedbackPageName('/admin/feedback')).toBe('Admin, Feedback')
    expect(feedbackPagePath('/usage?month=2026-12&who=Ava#x')).toBe('/usage')
  })
})
