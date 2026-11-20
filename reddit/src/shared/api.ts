/** Generic error detail for all responses. */
export type ErrorRsp = {error: string; status: number}

export type Endpoint = (typeof Endpoint)[keyof typeof Endpoint]
export const Endpoint = {
  Probe: 'api/probe',
  Saves: 'api/saves',
  SaveGet: 'api/saves/get',
  SavePut: 'api/saves/put',
  SaveRemove: 'api/saves/remove',
  OnAppInstall: 'internal/on/app/install',
  OnMenuNewPost: 'internal/on/menu/new-post',
} as const

export const EndpointMethod = {
  [Endpoint.Probe]: 'POST',
  [Endpoint.Saves]: 'GET',
  [Endpoint.SaveGet]: 'GET',
  [Endpoint.SavePut]: 'POST',
  [Endpoint.SaveRemove]: 'POST',
  [Endpoint.OnAppInstall]: 'POST',
  [Endpoint.OnMenuNewPost]: 'POST',
} as const satisfies {[endpoint: string]: 'GET' | 'POST'}

/** Spike: what the webview reported (scripts/probe.js). Logged, not stored. */
export type ProbeReq = {kind: string; at: number; data: unknown}
export type ProbeRsp = {ok: true}

/** A save's listing row: the game's SaveMeta (packages/client/src/local/host.ts), passed through as is. */
export type SaveMetaWire = {
  slot: string
  [k: string]: string | number | boolean | null
}
/** `user` is the Reddit username, or null when logged out (no saves are kept then). */
export type SavesListRsp = {user: string | null; saves: SaveMetaWire[]}
/** the gzipped world.json, base64 */
export type SaveData = {data: string}
export type SavePutReq = {meta: SaveMetaWire; data: string}
export type SaveRemoveReq = {slot: string}
