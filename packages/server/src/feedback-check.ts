/**
 * The Feedback box's server half (feedback.ts, docs/feedback.md), over real HTTP with GitHub stood in for:
 *   npm run feedback:check
 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Feedback, issueOf, parseFeedback, readFeedback, TEXT_MAX, isRepo } from './feedback';

let failed = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failed++; };

const dir = mkdtempSync(join(tmpdir(), 'civitas-feedback-'));
const file = join(dir, 'deep', 'feedback.jsonl');
let now = Date.UTC(2026, 0, 5, 12);
/** the stand-in for GitHub: records what it was sent, and can be made to fail */
const sent: { url: string; auth: string; body: { title: string; body: string; labels: string[] } }[] = [];
let githubUp = true;
const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (!githubUp) return new Response('{}', { status: 503 });
  sent.push({ url: String(url), auth: String((init?.headers as Record<string, string>).authorization), body: JSON.parse(String(init?.body)) });
  return new Response(JSON.stringify({ html_url: `https://github.com/acme/town/issues/${sent.length}` }), { status: 201 });
}) as typeof fetch;

const plain = new Feedback({ file, now: () => now });
const http = createServer((req, res) => { if (!plain.handle(req, res)) { res.writeHead(404); res.end(); } });
await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
const post = async (body: unknown, raw?: string) => {
  const r = await fetch(`${base}/api/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) });
  return { status: r.status, ...((await r.json()) as { ok?: boolean; id?: string; issue?: string; error?: string }) };
};

// ---- kept in the file ----
const a = await post({ kind: 'idea', text: 'Trams would be lovely', name: 'Ana', context: { build: 'abc1234', day: 12, secret: 'x', page: 'shared world' } });
ok(a.status === 200 && a.ok && !!a.id && !a.issue, 'a message is taken (200, an id, no issue without GitHub)');
ok(existsSync(file), 'the file and its folder are made on the first message');
let all = readFeedback(file);
ok(all.length === 1 && all[0].text === 'Trams would be lovely' && all[0].kind === 'idea' && all[0].name === 'Ana', 'it is in the file as sent');
ok(all[0].context?.build === 'abc1234' && all[0].context?.day === 12 && !('secret' in (all[0].context ?? {})), 'context keeps the known keys only');
ok(!readFileSync(file, 'utf8').includes('127.0.0.1'), "the sender's address is not stored");
ok(plain.config.issues === undefined, 'the config names no issue tracker without GitHub');

// ---- refused ----
ok((await post({ kind: 'bug', text: 'hi' })).status === 400, 'too short is refused');
ok((await post({ kind: 'bug' })).status === 400, 'no text is refused');
ok((await post(null, 'not json')).status === 400, 'a body that is not JSON is refused');
ok((await post({ text: 'x'.repeat(9000) })).status === 413, 'an oversized body is refused (413)');
ok((await fetch(`${base}/api/feedback`)).status === 405, 'GET is refused');
ok(readFeedback(file).length === 1, 'nothing refused was kept');
const long = parseFeedback({ text: 'y'.repeat(TEXT_MAX + 500), kind: 'nonsense' });
ok('entry' in long && long.entry.text.length === TEXT_MAX && long.entry.kind === 'other', 'long text is cut at the cap; an unknown kind is "other"');
const ctl = parseFeedback({ text: 'a\u0000b\u202ec\n\n\n\n\nd', name: 'Line\nBreak' });
ok('entry' in ctl && ctl.entry.text === 'abc\n\nd' && ctl.entry.name === 'Line Break', 'control and direction characters go; blank runs close up; a name is one line');

// ---- the limits ----
for (let i = 0; i < 4; i++) await post({ text: `message number ${i}` });
const sixth = await post({ text: 'one more than allowed' });
ok(sixth.status === 429, 'the sixth from one address in ten minutes is refused (429)');
now += 11 * 60_000;
ok((await post({ text: 'after the window' })).status === 200, 'and taken again after the window');
now -= 60 * 60_000; // the clock stepped back
ok((await post({ text: 'clock went backwards' })).status === 200, 'a clock that steps back does not lock an address out');
http.close();

// ---- issues ----
const file2 = join(dir, 'gh.jsonl');
const gh = new Feedback({ file: file2, now: () => now, fetch: fakeFetch, github: { repo: 'acme/town', token: 'tok' } });
ok(gh.config.issues === 'https://github.com/acme/town/issues', 'the config names the issue tracker');
const [c1, o1] = await gh.take({ kind: 'bug', text: 'Hey @octocat the <b>bridge</b> fell\n> not a quote | pipe', name: '@mallory', context: { page: 'a|b' } }, '1.1.1.1', 'Agent/1.0');
ok(c1 === 200 && 'ok' in o1 && o1.issue === 'https://github.com/acme/town/issues/1', 'with GitHub set, the answer carries the issue');
ok(sent[0].url === 'https://api.github.com/repos/acme/town/issues' && sent[0].auth === 'Bearer tok', 'it went to the repository with the token');
ok(!/@[A-Za-z]/.test(sent[0].body.title + sent[0].body.body), 'no mention survives into the issue');
ok(!sent[0].body.body.includes('<b>'), 'no HTML survives into the issue');
ok(sent[0].body.body.split('\n').slice(0, 2).every((l) => l.startsWith('> ')), "every line of the player's text is quoted");
ok(!sent[0].body.body.includes('Agent/1.0'), 'the browser is not put in the issue');
ok(sent[0].body.labels.join() === 'feedback,bug' && sent[0].body.title.startsWith('Bug: '), 'labelled and titled by kind');
ok(!sent[0].body.body.includes('a|b'), 'a pipe cannot break the table');
ok(readFeedback(file2)[0].issue === 'https://github.com/acme/town/issues/1' && readFeedback(file2)[0].agent === 'Agent/1.0', 'the file has the issue and the browser');
githubUp = false;
const [c2, o2] = await gh.take({ text: 'sent while GitHub was down' }, '1.1.1.2');
ok(c2 === 200 && 'ok' in o2 && !o2.issue, 'GitHub down: still taken, no issue');
all = readFeedback(file2);
ok(all.length === 2 && !all[1].issue, 'and it waits in the file for "npm run feedback -- send"');
githubUp = true;
for (let i = 0; i < 45; i++) await gh.take({ text: `flood message ${i}` }, `2.2.2.${i}`);
ok(sent.length === 39, `a day tries at most 40 issues, the failed one counted (${sent.length} opened)`);
ok(readFeedback(file2).length === 47, 'the rest are kept all the same');
for (let i = 0; i < 300; i++) await gh.take({ text: `flood message ${i}` }, `3.3.${i >> 8}.${i & 255}`);
ok(readFeedback(file2).length === 300, `a day keeps at most 300 messages (${readFeedback(file2).length})`);
now += 24 * 3600_000;
const [c3] = await gh.take({ text: 'the next day' }, '4.4.4.4');
ok(c3 === 200 && sent.length === 40, 'the next day both caps start again');

ok(issueOf({ id: 'i', at: 't', kind: 'idea', text: 'x'.repeat(200) }).title.length < 90, 'a long first line makes a short title');
ok(isRepo('reneodlt/civitas') && !isRepo('nope') && !isRepo('a/b/c') && !isRepo('a/b?x=1'), 'a repository is owner/name');

console.log(failed ? `\n${failed} FAILED` : '\nall ok');
process.exit(failed ? 1 : 0);
