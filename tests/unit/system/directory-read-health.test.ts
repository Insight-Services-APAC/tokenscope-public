import { describe, expect, it } from 'vitest'
import { directoryReadState, directoryReadStaleAfterHours, directoryReadWords } from '../../../shared/admin/directory-read-health'

const NOW = '2026-11-26T12:00:00.000Z'
const hoursAgo = (h: number) => new Date(new Date(NOW).getTime() - h * 3_600_000).toISOString()
const ago = (iso: string) => `AGO(${iso.slice(11, 13)})`

describe('directory read health', () => {
  it('is the read refresh interval plus 48 hours', () => {
    expect(directoryReadStaleAfterHours()).toBe(64)
  })
  it('healthy: a read 10 hours ago', () => {
    expect(directoryReadState(hoursAgo(10), NOW)).toBe('healthy')
    expect(directoryReadWords(hoursAgo(10), NOW, ago)).toEqual({ status: 'ok', summary: 'company directory read AGO(02)' })
  })
  it('stale: a read 65 hours ago is a problem and says how long', () => {
    expect(directoryReadState(hoursAgo(63), NOW)).toBe('healthy')
    const w = directoryReadWords(hoursAgo(65), NOW, ago)
    expect(w.status).toBe('problem')
    expect(w.summary).toContain('more than 64 hours ago')
  })
  it('never read: unknown, never counted healthy', () => {
    expect(directoryReadState(null, NOW)).toBe('never')
    expect(directoryReadWords(null, NOW, ago)).toEqual({ status: 'unknown', summary: 'the company directory has not been read yet' })
  })
})
