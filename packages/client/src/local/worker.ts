import { Gate, LocalHost, type SaveStore } from './host';
import { openSaves } from './idb';
import { openRemoteSaves, RemoteSavesRefused } from './remote';
import type { PortLike } from '../../../server/src/local/core';

/**
 * The local-mode worker (docs/local-mode.md): the whole game, off the render thread. local/client.ts starts it and posts
 * `{ctl:'init', devTools}` first; everything else waits behind the Gate until the last autosave is loaded (or a new city made).
 * One game per browser profile: a second tab waits a few seconds for the Web Lock, then says so instead of overwriting the saves.
 */
const scope = self as unknown as PortLike & { addEventListener(type: 'message', fn: (ev: MessageEvent) => void): void };
const gate = new Gate(scope);
let started = false;

scope.addEventListener('message', (ev) => {
  const d = ev.data as { ctl?: string; devTools?: boolean; remoteSaves?: string };
  if (started || !d || d.ctl !== 'init') return;
  started = true;
  void start(!!d.devTools, d.remoteSaves);
});

/** The page's server keeps saves (the Reddit app, local/remote.ts) when it names an endpoint; else, or when refused, IndexedDB. */
async function openStore(remote: string | undefined): Promise<SaveStore> {
  if (remote) {
    try {
      const r = await openRemoteSaves(remote);
      scope.postMessage({ ctl: 'identity', user: r.user, remote: true });
      return r.store;
    } catch (e) {
      const why = e instanceof RemoteSavesRefused ? 'Log in to Reddit to keep your city between visits.' : `Saving to the server is off (${(e as Error).message}), so this city lives in this browser for now.`;
      scope.postMessage({ ctl: 'error', msg: why });
    }
  }
  return openSaves();
}

async function start(devTools: boolean, remoteSaves?: string) {
  if (!(await lock())) {
    scope.postMessage({ ctl: 'error', fatal: true, msg: 'Civitas is already running in another tab of this browser. Close it, then reload this one.' });
    return;
  }
  let store: SaveStore | null = null;
  try { store = await openStore(remoteSaves); }
  catch (e) { scope.postMessage({ ctl: 'error', msg: `Saves are off in this browser (${(e as Error).message}); export the city to keep it` }); }
  const host = new LocalHost(gate, store, { devTools });
  try { await host.boot(); }
  catch (e) { scope.postMessage({ ctl: 'error', fatal: true, msg: `The game did not start: ${(e as Error).message}` }); return; }
  (self as unknown as { civitas: LocalHost }).civitas = host; // for a devtools console attached to the worker
  gate.open();
}

/** Hold the 'civitas-local' Web Lock for the worker's life (released when the tab closes). True without the API. */
function lock(): Promise<boolean> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) return Promise.resolve(true);
  return new Promise((ok) => {
    const signal = AbortSignal.timeout(4000);
    locks.request('civitas-local', { signal }, () => { ok(true); return new Promise<void>(() => {}); }).catch(() => ok(false));
  });
}
