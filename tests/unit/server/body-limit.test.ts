// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer, request, ServerResponse, type IncomingMessage, type Server } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { createApp, createEvent, eventHandler, readBody, readRawBody, toNodeListener, toWebRequest } from 'h3'
import { Readable } from 'node:stream'
import { enforceBodyLimit } from '../../../server/utils/body-limit'
import rateLimit from '../../../server/middleware/rate-limit'
import { resetInternalHmacKeyForTests, signInternalRequest, verifyInternalRequest } from '../../../server/auth/internal-request'

vi.mock('nitropack/runtime', () => ({ useRuntimeConfig: () => ({}) }))

const LIMIT = 2_000_000
const HMAC_KEY = 'body-limit-test-hmac-key-of-forty-chars!'

let server: Server
let port: number
let serverSocket: Socket
let handled = 0
let settled: Array<number | undefined> = []
let holdUntilGone = false
const savedKey = process.env.NUXT_INTERNAL_WORKER_HMAC_KEY

beforeAll(async () => {
  process.env.NUXT_INTERNAL_WORKER_HMAC_KEY = HMAC_KEY
  resetInternalHmacKeyForTests()
  const app = createApp()
  app.use(eventHandler(async (event) => {
    if (holdUntilGone) await new Promise((r) => event.node.req.socket.once('close', r))
    try {
      await enforceBodyLimit(event)
      settled.push(undefined)
    } catch (e) {
      settled.push((e as { statusCode?: number }).statusCode)
      throw e
    }
  }))
  app.use('/json', eventHandler(async (event) => {
    handled++
    return { got: (await readBody(event)) ?? null }
  }))
  app.use('/raw', eventHandler(async (event) => {
    handled++
    const raw = await readRawBody(event, false)
    return { length: raw?.length ?? 0, base64: raw?.toString('base64') ?? '' }
  }))
  app.use('/web', eventHandler(async (event) => {
    handled++
    return { text: await toWebRequest(event).text() }
  }))
  app.use('/signed', eventHandler(async (event) => {
    await verifyInternalRequest(event)
    return { ok: true }
  }))
  app.use('/get', eventHandler(() => ({ ok: true })))
  server = createServer(toNodeListener(app))
  server.on('connection', (s) => (serverSocket = s))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  if (savedKey === undefined) delete process.env.NUXT_INTERNAL_WORKER_HMAC_KEY
  else process.env.NUXT_INTERNAL_WORKER_HMAC_KEY = savedKey
  resetInternalHmacKeyForTests()
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
})

interface Reply { status: number; connection?: string; body: Record<string, unknown> }

function send(opts: { method?: string; path: string; chunks?: Buffer[]; headers?: Record<string, string> }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ port, host: '127.0.0.1', method: opts.method ?? 'POST', path: opts.path, headers: { 'content-type': 'application/json', ...opts.headers } }, (res) => {
      const out: Buffer[] = []
      res.on('data', (c) => out.push(c))
      res.on('end', () => {
        resolve({ status: res.statusCode!, connection: res.headers.connection, body: JSON.parse(Buffer.concat(out).toString('utf8')) })
      })
    })
    req.on('error', reject)
    if (!opts.headers?.['content-length']) req.setHeader('transfer-encoding', 'chunked')
    for (const c of opts.chunks ?? []) req.write(c)
    req.end()
  })
}

function rawSocket(head: string[]): { socket: Socket; reply: () => string; closed: Promise<void> } {
  const socket = connect(port, '127.0.0.1')
  let text = ''
  socket.on('data', (d) => (text += d.toString('latin1')))
  socket.on('error', () => {})
  const closed = new Promise<void>((r) => socket.once('close', () => r()))
  socket.write(`${head.join('\r\n')}\r\n\r\n`)
  return { socket, reply: () => text, closed }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timed out')
}

describe('a declared size', () => {
  it.each(['POST', 'PATCH', 'PUT', 'DELETE'])('%s of the limit is refused before a byte of it arrives', async (method) => {
    const c = rawSocket([`${method} /json HTTP/1.1`, 'Host: x', `Content-Length: ${LIMIT}`])
    await until(() => c.reply().startsWith('HTTP/1.1 '))
    expect(c.reply()).toMatch(/^HTTP\/1\.1 413 /)
    c.socket.destroy()
  })

  it('one byte under the limit is read', async () => {
    const body = Buffer.alloc(LIMIT - 1, 'a')
    const r = await send({ path: '/raw', chunks: [body], headers: { 'content-length': String(body.length) } })
    expect(r).toMatchObject({ status: 200, body: { length: LIMIT - 1 } })
  })
})

describe('an undeclared (chunked) size', () => {
  it.each(['POST', 'PATCH'])('%s that never ends gets 413 and a closed connection, without being held', async (method) => {
    const before = handled
    const c = rawSocket([`${method} /json HTTP/1.1`, 'Host: x', 'Transfer-Encoding: chunked'])
    const chunk = `10000\r\n${'a'.repeat(0x10000)}\r\n`
    let open = true
    void c.closed.then(() => (open = false))
    while (open && c.socket.bytesWritten < 64 * LIMIT) {
      await new Promise<void>((r) => c.socket.write(chunk, () => setImmediate(r)))
    }
    await c.closed
    expect(c.reply()).toMatch(/^HTTP\/1\.1 413 /)
    expect(c.reply().toLowerCase()).toContain('connection: close')
    expect(serverSocket.bytesRead).toBeLessThan(8 * LIMIT)
    expect(handled).toBe(before)
  })

  it('exactly the limit is refused and one byte under is read', async () => {
    const half = Buffer.alloc(LIMIT / 2, 'a')
    const under = await send({ path: '/raw', chunks: [half, half.subarray(1)] })
    expect(under).toMatchObject({ status: 200, body: { length: LIMIT - 1 } })
    const at = await send({ path: '/raw', chunks: [half, half] })
    expect(at).toMatchObject({ status: 413, connection: 'close' })
  })

  it('small JSON reaches readBody as the object', async () => {
    const r = await send({ path: '/json', chunks: [Buffer.from('{"a":'), Buffer.from('1}')] })
    expect(r).toMatchObject({ status: 200, body: { got: { a: 1 } } })
  })

  it('an empty body is answered', async () => {
    expect(await send({ path: '/json' })).toMatchObject({ status: 200, body: { got: null } })
    expect(await send({ path: '/raw' })).toMatchObject({ status: 200, body: { length: 0 } })
    expect(await send({ path: '/web' })).toMatchObject({ status: 200, body: { text: '' } })
  })

  it('a form is still parsed by readBody', async () => {
    const r = await send({ path: '/json', headers: { 'content-type': 'application/x-www-form-urlencoded' }, chunks: [Buffer.from('user=a&pass'), Buffer.from('word=b+c')] })
    expect(r.body).toEqual({ got: { user: 'a', password: 'b c' } })
  })

  it('raw bytes arrive identical, and toWebRequest (the MCP route) sees them', async () => {
    const bytes = Buffer.from([0, 255, 13, 10, 0xc3, 0x28, 1])
    const r = await send({ path: '/raw', chunks: [bytes.subarray(0, 3), bytes.subarray(3)] })
    expect(r.body.base64).toBe(bytes.toString('base64'))
    const web = await send({ path: '/web', chunks: [Buffer.from('{"jsonrpc":'), Buffer.from('"2.0"}')] })
    expect(web.body).toEqual({ text: '{"jsonrpc":"2.0"}' })
  })

  it('a worker request signed over its raw body verifies', async () => {
    const body = '{"note":"café"}'
    const timestamp = Math.floor(Date.now() / 1000)
    const signature = signInternalRequest({ timestamp, method: 'POST', path: '/', body, key: Buffer.from(HMAC_KEY) })
    const bytes = Buffer.from(body)
    const cut = bytes.indexOf(0xc3) + 1
    const r = await send({ path: '/signed', chunks: [bytes.subarray(0, cut), bytes.subarray(cut)], headers: { 'x-internal-timestamp': String(timestamp), 'x-internal-signature': signature } })
    expect(r).toMatchObject({ status: 200, body: { ok: true } })
  })

  it.each([['while it is being read', false], ['before it is read', true]])('a client that leaves %s neither hangs nor reaches the route', async (_when, early) => {
    settled = []
    holdUntilGone = early as boolean
    const before = handled
    const c = rawSocket(['POST /json HTTP/1.1', 'Host: x', 'Transfer-Encoding: chunked'])
    c.socket.write('5\r\n{"a":\r\n')
    await new Promise((r) => setTimeout(r, 100))
    c.socket.destroy()
    await until(() => settled.length === 1)
    holdUntilGone = false
    expect(settled).toEqual([400])
    expect(handled).toBe(before)
    expect((await send({ path: '/json', chunks: [Buffer.from('{}')] })).status).toBe(200)
  })
})

it('a GET is left alone', async () => {
  const r = await send({ method: 'GET', path: '/get', headers: { 'content-length': String(LIMIT) } })
  expect(r).toMatchObject({ status: 200, body: { ok: true } })
})

function chunkedEvent(source: Readable, path = '/api/v1/x') {
  const req = Object.assign(source, { method: 'POST', url: path, headers: { 'transfer-encoding': 'chunked' }, socket: { remoteAddress: '203.0.113.9' } })
  return createEvent(req as unknown as IncomingMessage, new ServerResponse(req as unknown as IncomingMessage))
}

it('keeps the bytes of a body, not the pieces it arrived in', async () => {
  const piece = Buffer.alloc(1)
  const source = new Readable({ read() {} })
  const event = chunkedEvent(source)
  const done = enforceBodyLimit(event)
  for (let i = 0; i < 40_000; i++) {
    piece[0] = i % 251
    source.emit('data', piece)
  }
  source.push(null)
  await done
  const body = (event.node.req as unknown as { rawBody: Buffer }).rawBody
  expect(body.length).toBe(40_000)
  expect(body.every((b, i) => b === i % 251)).toBe(true)
})

it('a caller over the rate limit is refused before any of the body is read', async () => {
  let refused = 0
  let read = false
  for (let i = 0; i < 1000 && refused === 0; i++) {
    read = false
    const source = new Readable({ read() { read = true; this.push(null) } })
    await rateLimit(chunkedEvent(source)).catch((e: { statusCode: number }) => (refused = e.statusCode))
    if (refused === 0) expect(read).toBe(true)
  }
  expect(refused).toBe(429)
  expect(read).toBe(false)
})
