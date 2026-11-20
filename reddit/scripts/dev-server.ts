// A Reddit-free stand-in for trying the app on this machine: serves public/ as the webview does, and answers /api/* with the
// real server (src/server/server.ts) over an in-memory Redis, as a made-up logged-in player (or logged out with --logged-out).
// Saves go to the real save endpoints, so the game's remote store (packages/client/src/local/remote.ts) is exercised end to end.
//
//   node --experimental-strip-types scripts/dev-server.ts [--port 4190] [--logged-out]
//   then open http://localhost:4190/splash.html (the post) or /play/index.html (the game)
import {createReadStream, existsSync, statSync} from 'node:fs'
import {createServer} from 'node:http'
import {extname, join, normalize} from 'node:path'
import {type Context, reddit, redis, runWithContext} from '@devvit/web/server'
import {onReq} from '../src/server/server.ts'

const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1] || 4190) || 4190
const loggedOut = args.includes('--logged-out')
const root = join(import.meta.dirname, '../public')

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
reddit.getCurrentUsername = async () => (loggedOut ? undefined : 'local_mayor')

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webp': 'image/webp',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
}

createServer((req, rsp) => {
  const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
  if (path.startsWith('/api/') || path.startsWith('/internal/')) {
    void runWithContext(
      {
        appName: 'civitas-world',
        postId: 't3_local',
        userId: loggedOut ? undefined : 't2_local',
      } as unknown as Context,
      () => onReq(req, rsp),
    )
    return
  }
  const file = normalize(join(root, path === '/' ? 'splash.html' : path))
  if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
    rsp.writeHead(404).end('not found')
    return
  }
  rsp.writeHead(200, {
    'Content-Type': types[extname(file)] ?? 'application/octet-stream',
  })
  createReadStream(file).pipe(rsp)
}).listen(port, () =>
  console.log(
    `http://localhost:${port}/splash.html (${loggedOut ? 'logged out' : 'logged in as local_mayor'})`,
  ),
)
