import type { SaveMeta, SaveStore } from './host';

/**
 * Local-mode saves kept by the page's own server instead of IndexedDB: what the Reddit app (reddit/src/server/saves.ts) offers,
 * since a Devvit webview's origin changes with every app version and its IndexedDB starts empty after each update. The page
 * names the endpoint with `<meta name="civitas-saves" content="/api/saves">` (reddit/scripts/copy-civitas.mjs adds it);
 * local/client.ts passes it to the worker, which opens this store, falling back to IndexedDB when it is refused.
 *
 *   GET  {base}               -> { user: string | null, saves: SaveMeta[] }   (user null: logged out, nothing kept)
 *   GET  {base}/get?slot=     -> { data: base64 }
 *   POST {base}/put           { meta, data: base64 }
 *   POST {base}/remove        { slot }
 */

export class RemoteSavesRefused extends Error {}

async function call<T>(url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, body === undefined
    ? { headers: { Accept: 'application/json' } }
    : { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try { msg = ((await r.json()) as { error?: string }).error ?? msg; } catch { /* not JSON */ }
    throw Object.assign(new Error(msg), { status: r.status });
  }
  return (await r.json()) as T;
}

function toBase64(b: Uint8Array) {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(s: string) {
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Open the server's saves for the signed-in player: `user` is their name; throws RemoteSavesRefused when logged out. */
export async function openRemoteSaves(base: string): Promise<{ store: SaveStore; user: string }> {
  const first = await call<{ user: string | null; saves: SaveMeta[] }>(base);
  if (!first.user) throw new RemoteSavesRefused('logged out');
  return {
    user: first.user,
    store: {
      async put(meta: SaveMeta, data: Uint8Array) { await call(`${base}/put`, { meta, data: toBase64(data) }); },
      async get(slot: string) {
        try { return fromBase64((await call<{ data: string }>(`${base}/get?slot=${encodeURIComponent(slot)}`)).data); }
        catch (e) { if ((e as { status?: number }).status === 404) return null; throw e; }
      },
      list: async () => (await call<{ saves: SaveMeta[] }>(base)).saves,
      async remove(slot: string) { await call(`${base}/remove`, { slot }); },
    },
  };
}
