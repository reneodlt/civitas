import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Feedback and suggestions for the developer (docs/feedback.md): the page's Feedback box posts to `POST /api/feedback`, and every
 * message is kept, one JSON object a line, in the feedback file (`FEEDBACK_FILE`, by default `feedback.jsonl` beside the world).
 * With `FEEDBACK_GITHUB_REPO` and `FEEDBACK_GITHUB_TOKEN` set, each one is also opened as an issue on that repository, labelled
 * `feedback` and by kind; the issue's address is then added to the file as a second line `{ id, issue }`. A message whose issue
 * could not be opened (GitHub down, the day's cap reached) stays in the file, and `npm run feedback -- send` opens it later.
 *
 * It is open to anyone who can reach the page, so it is bounded: the body and the text are capped, an address may send a few
 * in ten minutes, the day has a cap on messages and a lower one on issues, and a full file refuses more. The player's text is
 * never run or rendered here; in an issue it is quoted, with every @ made inert so nobody on GitHub is notified by a stranger.
 * The sender's address is used for the limit only and is never stored.
 */

export const FEEDBACK_KINDS = ['bug', 'idea', 'other'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export interface FeedbackEntry {
  id: string;
  /** ISO time */
  at: string;
  kind: FeedbackKind;
  text: string;
  /** the mayor's name, when the page knew one */
  name?: string;
  /** where they were: the build, the world, the day, their rank and the like (only the keys in CONTEXT_KEYS are kept) */
  context?: Record<string, string | number>;
  /** the browser, from the request (kept in the file, never put in an issue) */
  agent?: string;
  /** the issue it became (merged in by `readFeedback` from the `{ id, issue }` line) */
  issue?: string;
}

export interface FeedbackOpts {
  file: string;
  /** open an issue for each message: `repo` is owner/name */
  github?: { repo: string; token: string; api?: string };
  /** the last address in X-Forwarded-For is the sender (the server is behind one proxy that sets it) */
  trustProxy?: boolean;
  /** injected by the check */
  fetch?: typeof fetch;
  now?: () => number;
}

export const TEXT_MAX = 2000;
const TEXT_MIN = 5;
const BODY_MAX = 8 * 1024;
const NAME_MAX = 40;
/** an address: this many messages in the window */
const PER_ADDRESS = 5, WINDOW_MS = 10 * 60_000;
/** the whole server, a day: messages kept, and issues opened (the rest wait in the file) */
const PER_DAY = 300, ISSUES_PER_DAY = 40;
const FILE_MAX = 5 * 1024 * 1024;
const GITHUB_TIMEOUT_MS = 8000;
const CONTEXT_KEYS = ['build', 'page', 'world', 'day', 'rank', 'residents', 'view', 'screen', 'lang'] as const;
const KIND_LABEL: Record<FeedbackKind, string> = { bug: 'bug', idea: 'enhancement', other: 'question' };
const KIND_WORD: Record<FeedbackKind, string> = { bug: 'Bug', idea: 'Idea', other: 'Feedback' };

/** owner/name, as GitHub writes a repository */
export const isRepo = (s: string) => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(s);

/** control characters out (new lines and tabs stay), ends trimmed, runs of blank lines closed up */
const clean = (s: string, max: number) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const oneLine = (s: string, max: number) => clean(s, max * 2).replace(/\s+/g, ' ').slice(0, max);
/** for an issue: no mention reaches anyone, no HTML, and nothing closes the quote */
const inert = (s: string) => s.replace(/@/g, '@\u200b').replace(/</g, '&lt;');

/** What a message's body may be: anything else is refused with these words. */
export function parseFeedback(body: unknown): { entry: Omit<FeedbackEntry, 'id' | 'at'> } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Not a feedback message' };
  const b = body as Record<string, unknown>;
  const kind = FEEDBACK_KINDS.includes(b.kind as FeedbackKind) ? (b.kind as FeedbackKind) : 'other';
  if (typeof b.text !== 'string') return { error: 'Write a message first' };
  const text = clean(b.text, TEXT_MAX);
  if (text.length < TEXT_MIN) return { error: 'Write a little more, so it can be acted on' };
  const name = typeof b.name === 'string' ? oneLine(b.name, NAME_MAX) : '';
  const context: Record<string, string | number> = {};
  if (b.context && typeof b.context === 'object' && !Array.isArray(b.context)) {
    for (const k of CONTEXT_KEYS) {
      const v = (b.context as Record<string, unknown>)[k];
      if (typeof v === 'number' && Number.isFinite(v)) context[k] = v;
      else if (typeof v === 'string' && v.trim()) context[k] = oneLine(v, 120);
    }
  }
  return { entry: { kind, text, ...(name ? { name } : {}), ...(Object.keys(context).length ? { context } : {}) } };
}

/** The issue a message becomes. */
export function issueOf(e: FeedbackEntry): { title: string; body: string; labels: string[] } {
  const first = oneLine(e.text.split('\n')[0], 72);
  const title = `${KIND_WORD[e.kind]}: ${inert(first)}${e.text.length > first.length ? '…' : ''}`;
  const quote = inert(e.text).split('\n').map((l) => `> ${l}`).join('\n');
  const rows: [string, string][] = [['Kind', e.kind], ...(e.name ? [['Mayor', inert(e.name)] as [string, string]] : []),
    ...Object.entries(e.context ?? {}).map(([k, v]) => [k[0].toUpperCase() + k.slice(1), inert(String(v)).replace(/\|/g, '/')] as [string, string]), ['Sent', e.at], ['Id', e.id]];
  const body = `${quote}\n\n| | |\n|---|---|\n${rows.map(([k, v]) => `| ${k} | ${v} |`).join('\n')}\n\nSent from the game's Feedback box by a player; the text above is theirs, unedited.`;
  return { title, body, labels: ['feedback', KIND_LABEL[e.kind]] };
}

/** Every message in the file, oldest first, each with the issue it became if it has one. A line that does not parse is skipped. */
export function readFeedback(file: string): FeedbackEntry[] {
  if (!existsSync(file)) return [];
  const byId = new Map<string, FeedbackEntry>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as Partial<FeedbackEntry>;
      if (typeof j.id !== 'string') continue;
      if (typeof j.text === 'string') byId.set(j.id, j as FeedbackEntry);
      else if (typeof j.issue === 'string' && byId.has(j.id)) byId.get(j.id)!.issue = j.issue;
    } catch { /* a torn line */ }
  }
  return [...byId.values()];
}

/** Open the issue for one message; the issue's address, or why not. */
export async function openIssue(e: FeedbackEntry, gh: NonNullable<FeedbackOpts['github']>, doFetch: typeof fetch = fetch): Promise<{ url: string } | { error: string }> {
  try {
    const r = await doFetch(`${gh.api ?? 'https://api.github.com'}/repos/${gh.repo}/issues`, {
      method: 'POST', signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      headers: { authorization: `Bearer ${gh.token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'civitas-feedback', 'x-github-api-version': '2022-11-28' },
      body: JSON.stringify(issueOf(e)),
    });
    if (!r.ok) return { error: `GitHub answered ${r.status}` };
    const j = (await r.json()) as { html_url?: unknown };
    return typeof j.html_url === 'string' && /^https:\/\//.test(j.html_url) ? { url: j.html_url } : { error: 'GitHub gave no issue address' };
  } catch (err) { return { error: (err as Error).message || 'GitHub could not be reached' }; }
}

export function markIssue(file: string, id: string, url: string) { appendFileSync(file, JSON.stringify({ id, issue: url }) + '\n'); }

export class Feedback {
  private recent = new Map<string, number[]>();
  private day = '';
  private today = 0;
  private issuesToday = 0;
  private now: () => number;

  constructor(private o: FeedbackOpts) { this.now = o.now ?? Date.now; }

  /** what `/api/config` says of it: the page shows the box, and tells the player when their words become a public issue */
  get config(): { issues?: string } { return this.o.github ? { issues: `https://github.com/${this.o.github.repo}/issues` } : {}; }

  /** `POST /api/feedback`; true when the request was this one */
  handle(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.url?.split('?')[0] !== '/api/feedback') return false;
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' }); res.end(); return true; }
    if (req.method !== 'POST') { send(405, { error: 'POST a feedback message here' }); return true; }
    const chunks: Buffer[] = [];
    let size = 0, over = false;
    req.on('data', (c: Buffer) => { size += c.length; if (size > BODY_MAX) { over = true; chunks.length = 0; } else if (!over) chunks.push(c); });
    req.on('error', () => { /* the sender went away */ });
    req.on('end', () => {
      if (over) return send(413, { error: 'That message is too long' });
      let body: unknown;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'Not a feedback message' }); }
      void this.take(body, this.address(req), String(req.headers['user-agent'] ?? '')).then(([code, out]) => send(code, out), () => send(500, { error: 'The message could not be kept' }));
    });
    return true;
  }

  /** One message: checked, limited, kept, and opened as an issue when the server is set up for it. */
  async take(body: unknown, address: string, agent = ''): Promise<[number, { ok: true; id: string; issue?: string } | { error: string }]> {
    const parsed = parseFeedback(body);
    if ('error' in parsed) return [400, parsed];
    const now = this.now(), day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.day) { this.day = day; this.today = 0; this.issuesToday = 0; }
    const mine = (this.recent.get(address) ?? []).filter((t) => now - t < WINDOW_MS && t <= now);
    if (mine.length >= PER_ADDRESS) return [429, { error: 'That is a lot of feedback at once. Try again in a few minutes' }];
    if (this.today >= PER_DAY) return [429, { error: 'The feedback box is full for today. Try again tomorrow' }];
    try { if (existsSync(this.o.file) && statSync(this.o.file).size > FILE_MAX) return [507, { error: 'The feedback box is full' }]; } catch { /* kept or refused below */ }
    const entry: FeedbackEntry = { id: `${day.replace(/-/g, '')}-${randomBytes(4).toString('hex')}`, at: new Date(now).toISOString(), ...parsed.entry, ...(agent ? { agent: oneLine(agent, 200) } : {}) };
    try {
      mkdirSync(dirname(this.o.file), { recursive: true });
      appendFileSync(this.o.file, JSON.stringify(entry) + '\n');
    } catch (err) {
      console.error(`feedback: could not write ${this.o.file}: ${(err as Error).message}`);
      return [500, { error: 'The message could not be kept' }];
    }
    mine.push(now);
    this.recent.set(address, mine);
    if (this.recent.size > 5000) for (const [k, v] of this.recent) if (!v.some((t) => now - t < WINDOW_MS)) this.recent.delete(k);
    this.today++;
    console.log(`feedback ${entry.id} (${entry.kind}, ${entry.text.length} characters) kept`);
    if (!this.o.github || this.issuesToday >= ISSUES_PER_DAY) return [200, { ok: true, id: entry.id }];
    this.issuesToday++;
    const r = await openIssue(entry, this.o.github, this.o.fetch);
    if ('error' in r) { console.error(`feedback ${entry.id}: no issue opened (${r.error}); it is in the file, and "npm run feedback -- send" opens it later`); return [200, { ok: true, id: entry.id }]; }
    try { markIssue(this.o.file, entry.id, r.url); } catch { /* the issue exists; the file misses its address */ }
    return [200, { ok: true, id: entry.id, issue: r.url }];
  }

  private address(req: IncomingMessage): string {
    const fwd = this.o.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',').pop()?.trim() : '';
    return fwd || req.socket.remoteAddress || 'unknown';
  }
}
