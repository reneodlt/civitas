import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, test} from 'node:test'
import {type Context, reddit, redis, runWithContext} from '@devvit/web/server'
import {
  Endpoint,
  type ErrorRsp,
  type SaveData,
  type SavePutReq,
  type SavesListRsp,
} from '../shared/api.ts'
import {onReq} from './server.ts'

/** Redis in memory: strings and hashes, the commands saves.ts uses. */
const strings = new Map<string, string>()
const hashes = new Map<string, Map<string, string>>()
const hash = (k: string): Map<string, string> => {
  let h = hashes.get(k)
  if (!h) {
    h = new Map()
    hashes.set(k, h)
  }
  return h
}
const real = {...redis}
let userId: string | undefined = 't2_123'

let server: Server
let serverURL: string

before(async () => {
  Object.assign(redis, {
    get: async (k: string) => strings.get(k),
    set: async (k: string, v: string) => {
      strings.set(k, v)
      return 'OK'
    },
    del: async (...ks: string[]) => {
      for (const k of ks) strings.delete(k)
    },
    hGet: async (k: string, f: string) => hash(k).get(f),
    hSet: async (k: string, fv: Record<string, string>) => {
      for (const [f, v] of Object.entries(fv)) hash(k).set(f, v)
      return Object.keys(fv).length
    },
    hLen: async (k: string) => hash(k).size,
    hGetAll: async (k: string) => Object.fromEntries(hash(k)),
    hDel: async (k: string, fs: string[]) => {
      let n = 0
      for (const f of fs) if (hash(k).delete(f)) n++
      return n
    },
  })
  reddit.getCurrentUsername = async () => (userId ? 'mayor_ana' : undefined)

  server = createServer(async (req, rsp) => {
    await runWithContext(
      {
        appName: 'civitas-world',
        postId: 't3_123',
        userId,
        username: userId ? 'mayor_ana' : undefined,
      } as unknown as Context,
      () => onReq(req, rsp),
    )
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const info = server.address() as AddressInfo
  serverURL = `http://127.0.0.1:${info.port}`
})

after(async () => {
  Object.assign(redis, real)
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close(err => (err ? reject(err) : resolve()))
  })
})

beforeEach(() => {
  strings.clear()
  hashes.clear()
  userId = 't2_123'
})

const meta = (slot: string) => ({
  slot,
  label: slot,
  savedAt: 1,
  day: 3,
  tick: 900,
  citizens: 42,
  seed: 7,
  version: 9,
  bytes: 4,
  sandbox: false,
})

async function put(req: SavePutReq): Promise<Response> {
  return fetch(`${serverURL}/${Endpoint.SavePut}`, {
    body: JSON.stringify(req),
    headers: {'Content-Type': 'application/json'},
    method: 'POST',
  })
}

test('a save round-trips: put, list, get, remove', async () => {
  assert.equal(
    (await put({meta: meta('auto-1'), data: 'H4sIAA=='})).status,
    200,
  )

  const list = await fetch(`${serverURL}/${Endpoint.Saves}`)
  assert.equal(list.status, 200)
  assert.deepEqual<SavesListRsp>(await list.json(), {
    user: 'mayor_ana',
    saves: [meta('auto-1')],
  })

  const got = await fetch(`${serverURL}/${Endpoint.SaveGet}?slot=auto-1`)
  assert.equal(got.status, 200)
  assert.deepEqual<SaveData>(await got.json(), {data: 'H4sIAA=='})

  const rm = await fetch(`${serverURL}/${Endpoint.SaveRemove}`, {
    body: JSON.stringify({slot: 'auto-1'}),
    headers: {'Content-Type': 'application/json'},
    method: 'POST',
  })
  assert.equal(rm.status, 200)
  const gone = await fetch(`${serverURL}/${Endpoint.SaveGet}?slot=auto-1`)
  assert.equal(gone.status, 404)
})

test('saves are per player', async () => {
  await put({meta: meta('auto-1'), data: 'AAAA'})
  userId = 't2_other'
  const list = (await (
    await fetch(`${serverURL}/${Endpoint.Saves}`)
  ).json()) as SavesListRsp
  assert.deepEqual(list.saves, [])
})

test('logged out: listed as nobody, and nothing is kept', async () => {
  userId = undefined
  assert.deepEqual<SavesListRsp>(
    await (await fetch(`${serverURL}/${Endpoint.Saves}`)).json(),
    {user: null, saves: []},
  )
  const rsp = await put({meta: meta('auto-1'), data: 'AAAA'})
  assert.equal(rsp.status, 401)
  assert.equal(strings.size, 0)
})

test('bad slots and oversized cities are refused', async () => {
  assert.equal((await put({meta: meta('../x'), data: 'AAAA'})).status, 400)
  assert.equal(
    (await put({meta: meta('big'), data: 'A'.repeat(3_500_001)})).status,
    413,
  )
})

test('at most twelve saves; overwriting one is fine', async () => {
  for (let i = 0; i < 12; i++)
    assert.equal((await put({meta: meta(`s${i}`), data: 'AAAA'})).status, 200)
  assert.equal((await put({meta: meta('s12'), data: 'AAAA'})).status, 409)
  assert.equal((await put({meta: meta('s3'), data: 'BBBB'})).status, 200)
})

test('wrong method', async () => {
  const rsp = await fetch(`${serverURL}/${Endpoint.SavePut}`)
  assert.equal(rsp.status, 404)
  assert.deepEqual<ErrorRsp>(await rsp.json(), {
    error: 'not found',
    status: 404,
  })
})

test('404', async () => {
  const rsp = await fetch(serverURL)
  assert.equal(rsp.status, 404)
})
