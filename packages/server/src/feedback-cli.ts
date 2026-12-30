import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRepo, markIssue, openIssue, readFeedback } from './feedback';

/**
 * The feedback file from the command line (docs/feedback.md):
 *
 *   npm run feedback                 every message, oldest first
 *   npm run feedback -- waiting      only those with no issue yet
 *   npm run feedback -- send         open an issue for each of those (FEEDBACK_GITHUB_REPO, FEEDBACK_GITHUB_TOKEN)
 *   npm run feedback -- send --dry   say what it would open, and open nothing
 *
 * FEEDBACK_FILE names the file, as for the server (by default data/feedback.jsonl, beside the world).
 */
const here = dirname(fileURLToPath(import.meta.url));
const world = resolve(process.env.WORLD_FILE ?? join(here, '../../../data/world.json'));
const file = resolve(process.env.FEEDBACK_FILE ?? join(dirname(world), 'feedback.jsonl'));
const [cmd = 'list', ...flags] = process.argv.slice(2);
const all = readFeedback(file);
const waiting = all.filter((e) => !e.issue);

if (cmd === 'list' || cmd === 'waiting') {
  const show = cmd === 'list' ? all : waiting;
  for (const e of show) {
    const ctx = Object.entries(e.context ?? {}).map(([k, v]) => `${k} ${v}`).join(', ');
    console.log(`${e.id}  ${e.at.slice(0, 16).replace('T', ' ')}  ${e.kind}${e.name ? `  from ${e.name}` : ''}${e.issue ? `  ${e.issue}` : ''}`);
    console.log(e.text.split('\n').map((l) => `    ${l}`).join('\n'));
    if (ctx) console.log(`    (${ctx})`);
    console.log('');
  }
  console.log(`${show.length} of ${all.length} message${all.length === 1 ? '' : 's'} in ${file}; ${waiting.length} with no issue`);
} else if (cmd === 'send') {
  const dry = flags.includes('--dry');
  const repo = (process.env.FEEDBACK_GITHUB_REPO ?? '').trim(), token = (process.env.FEEDBACK_GITHUB_TOKEN ?? '').trim();
  if (!dry && (!isRepo(repo) || !token)) { console.error('Set FEEDBACK_GITHUB_REPO (owner/name) and FEEDBACK_GITHUB_TOKEN (a token that may open issues there), or add --dry'); process.exit(1); }
  let sent = 0;
  for (const e of waiting) {
    if (dry) { console.log(`would open: ${e.id}  ${e.kind}  ${e.text.split('\n')[0].slice(0, 80)}`); continue; }
    const r = await openIssue(e, { repo, token });
    if ('error' in r) { console.error(`${e.id}: ${r.error}; stopping, ${waiting.length - sent} left`); process.exit(1); }
    markIssue(file, e.id, r.url);
    console.log(`${e.id}  ${r.url}`);
    sent++;
    await new Promise((done) => setTimeout(done, 1500)); // GitHub asks that content is not created in bursts
  }
  console.log(dry ? `${waiting.length} would be opened` : `${sent} opened`);
} else {
  console.error('npm run feedback [-- list | waiting | send [--dry]]');
  process.exit(1);
}
