// Copies Civitas's offline build (packages/client/dist-local, from `npm run build:local` at the repo root) into public/play/,
// the Devvit "game" entry. Drops what a Reddit webview can't or shouldn't load: source maps, the service worker and PWA
// manifest, the third-party analytics tag and the inline script (the webview's CSP is expected to block both). Adds the
// civitas-saves meta (saves go to this app's server, src/server/saves.ts, not IndexedDB, which resets with each app version)
// and, with --probe (playtests only, never a published build), probe.js, which reports what the webview allows back to the
// playtest log.
import {cpSync, existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const probe = process.argv.includes('--probe')
const src = join(here, '../../packages/client/dist-local')
const out = join(here, '../public/play')
if (!existsSync(join(src, 'index.html'))) {
  console.error(
    `no build at ${src}; run \`npm run build:local\` at the repo root first`,
  )
  process.exit(1)
}

rmSync(out, {recursive: true, force: true})
const skip = /\.map$|(^|\/)(sw\.js|manifest\.webmanifest)$/
cpSync(src, out, {recursive: true, filter: p => !skip.test(p)})
if (probe) {
  cpSync(join(here, 'probe.js'), join(out, 'probe.js'))
  cpSync(join(here, 'probe-worker.js'), join(out, 'probe-worker.js'))
}

let html = readFileSync(join(out, 'index.html'), 'utf8')
const before = html
html = html
  .replace(/\s*<script src="https:\/\/[^"]*"[^>]*><\/script>/g, '')
  .replace(/\s*<script>[\s\S]*?<\/script>/g, '')
  .replace(/\s*<link rel="manifest"[^>]*>/g, '')
  .replace(
    '<head>',
    `<head>\n  <meta name="civitas-saves" content="/api/saves">${probe ? '\n  <script src="./probe.js"></script>' : ''}`,
  )
if (html === before)
  throw Error('index.html unchanged: has the build changed shape?')
if (/<script>/.test(html)) throw Error('an inline script is left in index.html')
writeFileSync(join(out, 'index.html'), html)
console.log(`copied ${src} -> ${out}${probe ? ' (with the probe)' : ''}`)
