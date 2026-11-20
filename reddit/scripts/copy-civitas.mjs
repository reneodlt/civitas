// Copies Civitas's offline build (packages/client/dist-local, from `npm run build:local` at the repo root) into public/play/,
// the Devvit "game" entry. Drops what a Reddit webview can't or shouldn't load: source maps, the service worker and PWA
// manifest, the third-party analytics tag and the inline script (the webview's CSP is expected to block both), and adds
// probe.js, which reports what the webview allows back to the playtest log.
import {cpSync, existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = join(here, '../../packages/client/dist-local')
const out = join(here, '../public/play')
if (!existsSync(join(src, 'index.html'))) {
  console.error(`no build at ${src}; run \`npm run build:local\` at the repo root first`)
  process.exit(1)
}

rmSync(out, {recursive: true, force: true})
const skip = /\.map$|(^|\/)(sw\.js|manifest\.webmanifest)$/
cpSync(src, out, {recursive: true, filter: p => !skip.test(p)})
cpSync(join(here, 'probe.js'), join(out, 'probe.js'))
cpSync(join(here, 'probe-worker.js'), join(out, 'probe-worker.js'))

let html = readFileSync(join(out, 'index.html'), 'utf8')
const before = html
html = html
  .replace(/\s*<script src="https:\/\/[^"]*"[^>]*><\/script>/g, '')
  .replace(/\s*<script>[\s\S]*?<\/script>/g, '')
  .replace(/\s*<link rel="manifest"[^>]*>/g, '')
  .replace('<head>', '<head>\n  <script src="./probe.js"></script>')
if (html === before) throw Error('index.html unchanged: has the build changed shape?')
if (/<script>/.test(html)) throw Error('an inline script is left in index.html')
writeFileSync(join(out, 'index.html'), html)
console.log(`copied ${src} -> ${out}`)
