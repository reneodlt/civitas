import type { ServerConfig } from '@msimcity/shared';
import { apiBase, serverConfig } from './serverApi';

/**
 * The Feedback box (docs/feedback.md): a bug, an idea or anything else, in the player's words, sent to the game server
 * (`POST /api/feedback`), which keeps it for the developer and, where it is set up to, opens it as an issue on GitHub. The box
 * says which before anything is sent: a message that becomes a public issue is public, with the mayor's name on it.
 *
 * One dialog for the game (the "feedback" chip, main.ts) and the home page (its footer link, landing.ts): it imports types and
 * serverApi only, so the home page does not load the game for it. A copy of the game with no server behind it (the offline
 * build on a static host) cannot send: the box says so and points at the issue tracker instead of taking text it would lose.
 */

export interface FeedbackContext { name?: string; context: Record<string, string | number> }

const KINDS: [id: string, label: string, hint: string][] = [
  ['idea', 'Suggestion', 'What would make the game better?'],
  ['bug', 'Something is broken', 'What happened, and what did you expect? Where on the map, if it matters.'],
  ['other', 'Anything else', 'Whatever you want the developer to know.'],
];
const TEXT_MAX = 2000;
const TRACKER = 'https://github.com/reneodlt/civitas/issues';
const DRAFT = 'msimcity.feedbackDraft';

let dialog: HTMLDialogElement | null = null;

/** Open the box. `ctx` is asked for when it is sent, so the day and the view are those of that moment. */
export function openFeedback(ctx: () => FeedbackContext, known?: ServerConfig) {
  if (dialog?.open) return;
  injectStyle();
  const d = (dialog = document.createElement('dialog'));
  d.id = 'feedbackBox';
  d.innerHTML = `<form method="dialog"><div class="fbhead"><h2>Feedback</h2><button type="button" class="fbclose" title="Close" aria-label="Close">×</button></div>
<p class="fbnote"></p>
<div class="fbkinds" role="radiogroup" aria-label="What it is"></div>
<textarea maxlength="${TEXT_MAX}" rows="7" aria-label="Your message"></textarea>
<div class="fbfoot"><span class="fbstate" role="status"></span><span class="fbcount"></span><button type="submit" class="fbsend" disabled>Send</button></div></form>`;
  const q = <T extends HTMLElement>(sel: string) => d.querySelector<T>(sel)!;
  const note = q('.fbnote'), kinds = q('.fbkinds'), text = q<HTMLTextAreaElement>('textarea'), state = q('.fbstate'), count = q('.fbcount'), send = q<HTMLButtonElement>('.fbsend');
  let kind = 'idea', can = false, busy = false;
  for (const [id, label, hint] of KINDS) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.setAttribute('role', 'radio');
    const pick = () => { kind = id; text.placeholder = hint; for (const o of kinds.children) o.setAttribute('aria-checked', String(o === b)); };
    b.onclick = pick;
    kinds.append(b);
    if (id === kind) pick();
  }
  try { text.value = sessionStorage.getItem(DRAFT) ?? ''; } catch { /* no storage */ }
  const refresh = () => {
    count.textContent = text.value.length > TEXT_MAX - 300 ? `${TEXT_MAX - text.value.length} left` : '';
    send.disabled = !can || busy || text.value.trim().length < 5;
  };
  text.oninput = () => { try { sessionStorage.setItem(DRAFT, text.value); } catch { /* no storage */ } state.textContent = ''; refresh(); };
  const close = () => { d.close(); d.remove(); dialog = null; };
  q('.fbclose').onclick = close;
  d.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  d.addEventListener('pointerdown', (e) => { if (e.target === d) close(); }); // the backdrop
  d.addEventListener('keydown', (e) => e.stopPropagation()); // the game's shortcuts stay out of it

  // what this server does with a message; a page with no server behind it cannot send one
  note.textContent = 'Checking where this goes…';
  void (known?.feedback ? Promise.resolve(known) : serverConfig()).then((cfg) => {
    if (!cfg.feedback) {
      note.replaceChildren('This copy of the game has no server to take feedback. Write it on the ', link(TRACKER, 'issue tracker'), ' instead.');
      text.disabled = true;
      return;
    }
    can = true;
    if (cfg.feedback.issues && /^https:\/\/github\.com\//.test(cfg.feedback.issues)) note.replaceChildren('Goes to the developer, and is posted as a ', link(cfg.feedback.issues, 'public issue on GitHub'), ' with your mayor’s name and the day and place in the game. Leave out anything private.');
    else note.textContent = 'Goes to the developer, with your mayor’s name and the day and place in the game. Leave out anything private.';
    refresh();
  });

  q<HTMLFormElement>('form').onsubmit = (e) => {
    e.preventDefault();
    if (send.disabled) return;
    busy = true; refresh();
    state.className = 'fbstate'; state.textContent = 'Sending…';
    const c = ctx();
    void fetch(`${apiBase()}/api/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ kind, text: text.value, ...(c.name ? { name: c.name } : {}), context: { ...c.context, screen: `${innerWidth}x${innerHeight}`, lang: navigator.language } }) })
      .then(async (r) => ({ r, j: (await r.json().catch(() => ({}))) as { ok?: boolean; issue?: string; error?: string } }))
      .then(({ r, j }) => {
        busy = false;
        if (!r.ok || !j.ok) { state.className = 'fbstate err'; state.textContent = j.error ?? 'It could not be sent. Your message is still here; try again'; return refresh(); }
        try { sessionStorage.removeItem(DRAFT); } catch { /* no storage */ }
        text.value = ''; text.disabled = true; kinds.hidden = true; count.textContent = '';
        state.className = 'fbstate done';
        if (j.issue && /^https:\/\/github\.com\//.test(j.issue)) state.replaceChildren('Sent, thank you. ', link(j.issue, 'Follow it on GitHub'));
        else state.textContent = 'Sent, thank you.';
        send.textContent = 'Close'; send.disabled = false; send.type = 'button'; send.onclick = close;
      })
      .catch(() => { busy = false; state.className = 'fbstate err'; state.textContent = 'It could not be sent. Your message is still here; try again'; refresh(); });
  };

  document.body.append(d);
  d.showModal();
  text.focus();
}

function link(href: string, label: string) {
  const a = document.createElement('a');
  a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = label;
  return a;
}

let styled = false;
function injectStyle() {
  if (styled) return;
  styled = true;
  const style = document.createElement('style');
  style.textContent = `
#feedbackBox { width: min(460px, calc(100vw - 32px)); padding: 16px 18px; color: var(--fg, #e6e9ef); background: #151a22; border: 1px solid rgba(255,255,255,0.14); border-radius: 12px; font: 13px/1.45 system-ui, sans-serif; }
#feedbackBox::backdrop { background: rgba(5,8,12,0.6); }
#feedbackBox .fbhead { display: flex; align-items: baseline; justify-content: space-between; }
#feedbackBox h2 { margin: 0; font-size: 17px; }
#feedbackBox .fbclose { padding: 0 8px; font: inherit; font-size: 15px; color: inherit; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.14); border-radius: 6px; cursor: pointer; }
#feedbackBox .fbnote { margin: 6px 0 12px; color: var(--muted, #8a93a3); }
#feedbackBox a { color: var(--accent, #62d2a2); }
#feedbackBox .fbkinds { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
#feedbackBox .fbkinds[hidden] { display: none; }
#feedbackBox .fbkinds button { padding: 4px 11px; font: inherit; color: inherit; background: transparent; border: 1px solid rgba(255,255,255,0.18); border-radius: 999px; cursor: pointer; }
#feedbackBox .fbkinds button[aria-checked="true"] { color: #07110c; background: var(--accent, #62d2a2); border-color: var(--accent, #62d2a2); }
#feedbackBox textarea { box-sizing: border-box; width: 100%; padding: 8px 10px; font: inherit; color: inherit; background: #0e1116; border: 1px solid rgba(255,255,255,0.18); border-radius: 8px; resize: vertical; }
#feedbackBox textarea:disabled { opacity: 0.5; }
#feedbackBox :focus-visible { outline: 2px solid var(--accent, #62d2a2); outline-offset: 1px; }
#feedbackBox .fbfoot { display: flex; align-items: center; gap: 10px; margin-top: 10px; }
#feedbackBox .fbstate { flex: 1; color: var(--muted, #8a93a3); }
#feedbackBox .fbstate.err { color: var(--danger, #ff6b6b); }
#feedbackBox .fbstate.done { color: inherit; }
#feedbackBox .fbcount { color: var(--muted, #8a93a3); font-variant-numeric: tabular-nums; }
#feedbackBox .fbsend { padding: 6px 16px; font: inherit; font-weight: 600; color: #07110c; background: var(--accent, #62d2a2); border: 0; border-radius: 8px; cursor: pointer; }
#feedbackBox .fbsend:disabled { opacity: 0.45; cursor: default; }
`;
  document.head.append(style);
}
