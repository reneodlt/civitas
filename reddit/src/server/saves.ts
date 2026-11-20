import {context, reddit, redis} from '@devvit/web/server'
import type {
  SaveData,
  SaveMetaWire,
  SavePutReq,
  SavesListRsp,
} from '../shared/api.ts'

/**
 * Civitas saves for the signed-in Reddit user, in this installation's Redis (docs: capabilities/server/redis). The game's
 * worker talks to these through packages/client/src/local/remote.ts, a SaveStore like local/idb.ts.
 *
 *   saves:{userId}:meta        hash, slot -> SaveMeta JSON (a listing reads only this)
 *   saves:{userId}:data:{slot}  the gzipped world.json, base64
 *
 * Data is written before meta, so a listed save always has its data; a put that dies half way leaves at worst an orphaned
 * data key that the next put of that slot overwrites. Logged-out players get 401 and keep browser saves instead.
 */

/** 'auto-1', 'auto-2', or a named save; the game's slots are short words */
const SLOT = /^[\w .-]{1,64}$/
/** autosaves plus this many named saves per player */
const MAX_SLOTS = 12
/** base64 of the gzipped city; the request limit is 4 MB, and Redis takes 5 MB per request */
const MAX_DATA = 3_500_000

export class HttpError extends Error {
  readonly status: number
  constructor(status: number, msg: string) {
    super(msg)
    this.status = status
  }
}

function user(): string {
  const id = context.userId
  if (!id) throw new HttpError(401, 'log in to Reddit to keep your city')
  return id
}

const metaKey = (u: string) => `saves:${u}:meta`
const dataKey = (u: string, slot: string) => `saves:${u}:data:${slot}`

function slotOf(v: unknown): string {
  if (typeof v !== 'string' || !SLOT.test(v))
    throw new HttpError(400, 'bad slot')
  return v
}

export async function listSaves(): Promise<SavesListRsp> {
  const u = context.userId
  if (!u) {
    console.log('[saves] list logged-out')
    return {user: null, saves: []}
  }
  const all = await redis.hGetAll(metaKey(u))
  const saves: SaveMetaWire[] = []
  for (const json of Object.values(all)) {
    try {
      saves.push(JSON.parse(json))
    } catch {
      // a corrupt meta row hides that save rather than the whole list
    }
  }
  const name = await reddit.getCurrentUsername().catch(() => undefined)
  console.log(`[saves] list ${u} ${saves.length} saves`)
  return {user: name ?? u, saves}
}

export async function getSave(slot: string): Promise<SaveData> {
  const u = user()
  const data = await redis.get(dataKey(u, slotOf(slot)))
  if (data === undefined) throw new HttpError(404, 'no such save')
  console.log(`[saves] get ${u} ${slot}`)
  return {data}
}

export async function putSave(req: SavePutReq): Promise<{ok: true}> {
  const u = user()
  const slot = slotOf(req?.meta?.slot)
  if (typeof req.data !== 'string' || req.data.length > MAX_DATA)
    throw new HttpError(413, 'this city is too big to save here')
  const existing = await redis.hGet(metaKey(u), slot)
  if (existing === undefined && (await redis.hLen(metaKey(u))) >= MAX_SLOTS)
    throw new HttpError(
      409,
      `you have ${MAX_SLOTS} saves already; delete one first`,
    )
  await redis.set(dataKey(u, slot), req.data)
  await redis.hSet(metaKey(u), {[slot]: JSON.stringify({...req.meta, slot})})
  console.log(
    `[saves] put ${u} ${slot} ${Math.round((req.data.length * 3) / 4 / 1024)} KB`,
  )
  return {ok: true}
}

export async function removeSave(slot: string): Promise<{ok: true}> {
  const u = user()
  const s = slotOf(slot)
  await redis.hDel(metaKey(u), [s])
  await redis.del(dataKey(u, s))
  return {ok: true}
}
