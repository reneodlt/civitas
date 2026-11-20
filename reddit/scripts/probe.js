// Spike probe, loaded first in play/index.html. Reports what the Reddit webview allows (module workers, IndexedDB,
// Web Locks, WebGL), any page errors, and frame rate, to POST /api/probe, which logs it in the playtest terminal.
;(() => {
  const t0 = performance.now()
  const send = (kind, data) =>
    fetch('/api/probe', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        kind,
        at: Math.round(performance.now() - t0),
        data,
      }),
    }).catch(() => {})

  let errors = 0
  addEventListener(
    'error',
    e => {
      if (errors++ < 20)
        send('error', {
          msg: String(e.message || e.target?.src || e.target?.href || e),
          src: e.filename,
          line: e.lineno,
        })
    },
    true,
  )
  addEventListener('unhandledrejection', e => {
    if (errors++ < 20)
      send('rejection', {msg: String(e.reason?.stack || e.reason)})
  })
  addEventListener('securitypolicyviolation', e => {
    if (errors++ < 20)
      send('csp', {
        directive: e.violatedDirective,
        blocked: e.blockedURI,
        policy: e.originalPolicy?.slice(0, 600),
      })
  })

  const timeout = (p, ms) =>
    Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(Error('timeout')), ms)),
    ])
  const tryIt = async f => {
    try {
      return await timeout(Promise.resolve(f()), 3000)
    } catch (e) {
      return `FAIL ${e?.message || e}`
    }
  }

  const caps = async () => ({
    ua: navigator.userAgent,
    viewport: `${innerWidth}x${innerHeight} @${devicePixelRatio}`,
    origin: location.origin,
    path: location.pathname,
    secure: isSecureContext,
    crossOriginIsolated: self.crossOriginIsolated,
    cores: navigator.hardwareConcurrency,
    memoryGB: navigator.deviceMemory,
    moduleWorker: await tryIt(
      () =>
        new Promise((res, rej) => {
          const w = new Worker(new URL('./probe-worker.js', location.href), {
            type: 'module',
          })
          w.onmessage = e => {
            res(`ok ${JSON.stringify(e.data)}`)
            w.terminate()
          }
          w.onerror = e => rej(Error(e.message || 'worker error'))
          w.postMessage('hi')
        }),
    ),
    indexedDB: await tryIt(
      () =>
        new Promise((res, rej) => {
          const r = indexedDB.open('civitas-probe', 1)
          r.onupgradeneeded = () => r.result.createObjectStore('s')
          r.onsuccess = () => {
            r.result.close()
            res('ok')
          }
          r.onerror = () => rej(r.error)
        }),
    ),
    webLocks: await tryIt(() =>
      navigator.locks
        ? navigator.locks.request('civitas-probe', () => 'ok')
        : 'missing',
    ),
    storageEstimate: await tryIt(async () => {
      const e = await navigator.storage?.estimate?.()
      return e
        ? `${Math.round((e.usage ?? 0) / 1e6)}MB of ${Math.round((e.quota ?? 0) / 1e6)}MB`
        : 'missing'
    }),
    localStorage: await tryIt(() => {
      localStorage.setItem('civitas-probe', '1')
      return 'ok'
    }),
    webgl2: await tryIt(() => {
      const gl = document.createElement('canvas').getContext('webgl2')
      if (!gl) return 'missing'
      const dbg = gl.getExtension('WEBGL_debug_renderer_info')
      return `ok ${dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ''}`
    }),
    audioContext: typeof AudioContext,
  })
  caps().then(c => send('caps', c))

  // Frame rate and long frames over 10 s windows, five times (the first while the game boots).
  let frames = 0
  let long = 0
  let last = performance.now()
  let windows = 0
  const tick = now => {
    frames++
    if (now - last > 50) long++
    last = now
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  const iv = setInterval(() => {
    send('fps', {
      fps: +(frames / 10).toFixed(1),
      longFrames: long,
      visible: document.visibilityState,
      canvas: (() => {
        const c = document.getElementById('c')
        return c ? `${c.width}x${c.height}` : 'none'
      })(),
    })
    frames = 0
    long = 0
    if (++windows >= 5) clearInterval(iv)
  }, 10000)
})()
