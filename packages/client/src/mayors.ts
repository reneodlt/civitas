import { RANKS, type PlayerDTO } from '@msimcity/shared';
import type { ClientWorld } from './world';
import { displayCss } from './ownerColour';

/**
 * The mayors of a shared world (docs/multiplayer.md): the "mayors" chip in the top bar and its panel, a row for everyone in the
 * `players` message with the most residents first: their colour, whether they are on now, their settlement rank and residents,
 * and a plain "bot" tag on a mayor the server plays. A click visits their town: the road end of their charter in a universe,
 * else the middle of their largest parcel. The Commons (the system's land) is nobody's town and is left out.
 *
 * The chip is there wherever there are neighbours to see: a universe, or any live world with a second mayor; never in a local
 * game, a sandbox (test cities and demos) or a read-only showcase. It asks the server for nothing: main.ts hands it every
 * `players` message, and an open panel changes its rows in place, so a figure ticking over never swallows a click or the focus.
 */
export interface MayorsDeps {
  world: ClientWorld;
  /** a local game: one mayor, and nobody else can come */
  local: boolean;
  /** fly to a town */
  visit(x: number, y: number): void;
  toast(kind: 'info' | 'error', msg: string): void;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;
const residents = (p: PlayerDTO) => p.progress.housed ?? 0;

interface Row { el: HTMLButtonElement; sw: HTMLElement; dot: HTMLElement; name: HTMLElement; you: HTMLElement; bot: HTMLElement; rank: HTMLElement; res: HTMLElement }

export class MayorsPanel {
  private chip = document.createElement('button');
  private panel = document.createElement('div');
  private sub: HTMLElement;
  private list: HTMLElement;
  private open = false;
  private mayors: PlayerDTO[] = [];
  private rows = new Map<string, Row>();

  constructor(private d: MayorsDeps) {
    injectStyle();
    this.chip.id = 'mayorsBtn'; this.chip.className = 'chip hidden'; this.chip.textContent = 'mayors';
    this.chip.title = 'Mayors: everyone building in this world, their rank and residents; click one to visit their town';
    document.getElementById('techBtn')!.before(this.chip);
    this.chip.onclick = () => this.toggle();
    this.panel.id = 'mayorsPanel'; this.panel.className = 'hidden';
    this.panel.innerHTML = '<div class="myhead"><h2>Mayors</h2><button class="myclose" title="Close" aria-label="Close">×</button></div><div class="mysub"></div><div class="mylist"></div>';
    this.sub = this.panel.querySelector('.mysub')!;
    this.list = this.panel.querySelector('.mylist')!;
    this.panel.querySelector<HTMLButtonElement>('.myclose')!.onclick = () => this.toggle(false);
    document.getElementById('ui')!.append(this.panel);
    // it stands left of the building panel, so a visited town can be clicked about in; the panels that need the same room take it over
    document.addEventListener('pointerdown', (e) => {
      if (this.open && (e.target as Element | null)?.closest?.('#linesBtn, #chartsBtn, #newsBtn, #adsBtn, #problemsBtn')) this.toggle(false);
    });
  }

  /** every `players` message, and the welcome's list, once the world has taken them in (main.ts) */
  update(players: readonly PlayerDTO[]) {
    const w = this.d.world;
    this.mayors = players.filter((p) => p.id !== 'sys').sort((a, b) => residents(b) - residents(a) || a.name.localeCompare(b.name));
    const show = !this.d.local && !w.sandbox && !w.spectate && (!!w.universe || this.mayors.length > 1);
    this.chip.classList.toggle('hidden', !show);
    if (!show) this.toggle(false);
    else if (this.open) this.render();
  }

  toggle(on = !this.open) {
    if (on === this.open) return;
    this.open = on;
    this.panel.classList.toggle('hidden', !on);
    this.chip.classList.toggle('on', on);
    if (on) this.render();
  }

  private render() {
    const bots = this.mayors.filter((p) => p.bot).length, people = this.mayors.length - bots;
    const online = this.mayors.filter((p) => p.online && !p.bot).length;
    this.sub.textContent = [plural(people, 'person', 'people'), ...(bots ? [`${plural(bots, 'bot')} played by the server`] : []), `${online.toLocaleString('en-GB')} online`].join(' · ');
    const gone = new Set(this.rows.keys());
    this.mayors.forEach((p, i) => {
      gone.delete(p.id);
      let r = this.rows.get(p.id);
      if (!r) this.rows.set(p.id, (r = this.row(p.id)));
      this.paint(r, p);
      if (this.list.children[i] !== r.el) this.list.insertBefore(r.el, this.list.children[i] ?? null); // only when the order changed
    });
    for (const id of gone) { this.rows.get(id)!.el.remove(); this.rows.delete(id); }
  }

  private row(id: string): Row {
    const el = document.createElement('button');
    el.className = 'myrow';
    el.innerHTML = '<i class="mysw"></i><span class="mywho"><span class="myname"></span><i class="mydot"></i><span class="mytag myyou">you</span><span class="mytag mybot" title="A mayor played by the server, not a person">bot</span></span><span class="myrank"></span><span class="myres"></span>';
    el.onclick = () => this.visit(id);
    const q = (c: string) => el.querySelector<HTMLElement>(c)!;
    return { el, sw: q('.mysw'), dot: q('.mydot'), name: q('.myname'), you: q('.myyou'), bot: q('.mybot'), rank: q('.myrank'), res: q('.myres') };
  }

  private paint(r: Row, p: PlayerDTO) {
    const set = (el: HTMLElement, text: string) => { if (el.textContent !== text) el.textContent = text; };
    const me = p.id === this.d.world.me;
    r.el.classList.toggle('me', me);
    r.el.title = me ? 'Back to your own town' : `Visit ${p.name}'s town`;
    r.sw.style.background = displayCss(p.color); // as the line round their land (ownerColour.ts)
    set(r.name, p.name);
    r.dot.hidden = !!p.bot; // a bot is always on: the dot is for people
    r.dot.classList.toggle('on', p.online);
    r.dot.title = p.online ? 'Online now' : 'Away';
    r.you.hidden = !me;
    r.bot.hidden = !p.bot;
    set(r.rank, p.rank === undefined ? '' : RANKS[p.rank]?.name ?? '');
    set(r.res, plural(residents(p), 'resident'));
  }

  private visit(id: string) {
    const p = this.mayors.find((q) => q.id === id);
    if (!p) return;
    const at = p.home ?? this.largestParcel(id);
    if (at) this.d.visit(at[0], at[1]);
    else this.d.toast('info', id === this.d.world.me ? 'You have no land yet' : `${p.name} has no land yet`);
  }

  /** The middle of a mayor's largest parcel. */
  private largestParcel(id: string): [number, number] | null {
    let best: [number, number] | null = null, area = 0;
    for (const q of this.d.world.parcels.values()) {
      if (q.owner !== id || q.w * q.h <= area) continue;
      area = q.w * q.h; best = [Math.floor(q.x + q.w / 2), Math.floor(q.y + q.h / 2)];
    }
    return best;
  }
}

function injectStyle() {
  const style = document.createElement('style');
  style.textContent = `
#mayorsBtn.hidden, #mayorsPanel.hidden, #mayorsPanel [hidden] { display: none; }
#mayorsPanel { position: absolute; z-index: 6; right: 376px; top: 52px; width: min(340px, calc(100vw - 24px)); max-height: calc(100vh - 80px); overflow-y: auto; padding: 12px 14px;
  background: var(--panel); border: 1px solid var(--line); border-radius: 12px; backdrop-filter: blur(10px); font-size: 12px; }
#mayorsPanel .myhead { display: flex; align-items: baseline; justify-content: space-between; }
#mayorsPanel h2 { margin: 0; font-size: 16px; }
#mayorsPanel .myclose { padding: 0 7px; font: inherit; font-size: 14px; color: var(--fg); background: rgba(255,255,255,0.05); border: 1px solid var(--line); border-radius: 6px; cursor: pointer; }
#mayorsPanel .mysub { margin: 2px 0 8px; color: var(--muted); }
#mayorsPanel .myrow { display: grid; grid-template-columns: 10px minmax(0, 1fr) auto 84px; align-items: center; gap: 8px; width: calc(100% + 12px); margin: 0 -6px; padding: 6px; border: 0; border-radius: 6px;
  background: transparent; color: var(--fg); font: inherit; text-align: left; cursor: pointer; }
#mayorsPanel .myrow:hover { background: rgba(255,255,255,0.07); }
#mayorsPanel .myrow.me { background: rgba(98,210,162,0.1); }
#mayorsPanel .myrow:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
#mayorsPanel .mysw { width: 10px; height: 10px; border-radius: 50%; }
#mayorsPanel .mywho { display: flex; align-items: center; gap: 6px; min-width: 0; }
#mayorsPanel .myname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
#mayorsPanel .mydot { flex: none; width: 7px; height: 7px; border-radius: 50%; border: 1px solid var(--muted); }
#mayorsPanel .mydot.on { background: var(--accent); border-color: var(--accent); }
#mayorsPanel .mytag { flex: none; padding: 0 6px; border: 1px solid var(--line); border-radius: 999px; font-size: 10px; line-height: 15px; color: var(--muted); }
#mayorsPanel .mytag.myyou { color: var(--accent); border-color: rgba(98,210,162,0.5); }
#mayorsPanel .myrank { color: var(--muted); }
#mayorsPanel .myres { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
@media (max-width: 1100px) { #mayorsPanel { right: 12px; } }
body.fpv-full #mayorsPanel { display: none !important; }
`;
  document.head.append(style);
}
