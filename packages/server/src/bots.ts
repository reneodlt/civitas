import { RANKS, TECH, rankNeeds, ZONE_COST, TICKS_PER_DAY, TICKS_PER_HOUR, isRoad, zoneOf, type ClientMsg, type Tool } from '@msimcity/shared';
import { pathBetween } from './pathfinding';
import type { Game } from './game';
import type { Conn } from './transport';
import type { Player } from './world';

/**
 * Mayors the server plays (docs/multiplayer.md), so a shared world has towns in it before the people arrive.
 *
 * A bot is a client: it joins over a connection of its own (Net.addBot), is given a charter like anyone, and from there
 * every change it makes is an intent on that connection, checked and charged by the same code as a person's. It has no
 * dev tools, no extra money and no way round the rules. What it does not do is watch: it holds no chunk subscriptions
 * (so the server streams it no tiles and no citizens) and reads the ground, its treasury and its rank straight from the
 * world instead, which a person's screen shows them anyway.
 *
 * How it plays is bot F's game (loadtest/botf.ts, the card-following player the ranks were tuned with), turned from a
 * script that drives the clock into moves made once every `pace` game hours: an opening street, camp and six rows of
 * homes; then cover, a park and the library, another builders' yard when lots wait, every technology on its list once
 * ready and affordable, power for two-storey streets, a bus line, and the next block or row. It plays it
 * slowly (BOT_PACES) and only while a person is in the world (Bots.tick), so its town trails a keen person's. Each bot's `style` (from its name) mirrors its plan north to south, sets its pace and
 * says how many blocks it lays before it is content, so the towns differ and the world's load stays bounded.
 *
 * Its plan is kept on its player record (`bot`), which the snapshot saves, so a restart carries on where it stopped.
 */

/** One block of the plan: 16×9 (Z R Z Z R Z Z R Z), its zone rows and the streets between them. */
interface Block { x0: number; y0: number; bought: boolean; rows: { y: number; zone: string | null }[]; roadRows: number[] }

export interface BotPlan {
  v: 1;
  /** mirror the plan about the road in (-1), game hours between moves, blocks laid before it stops spreading */
  style: { flip: 1 | -1; pace: number; cap: number };
  blocks: Block[];
  nextBlock: number;
  /** game days (world.tick / TICKS_PER_DAY) when it joined, and the tick of its next move */
  t0: number; nextAt: number;
  moves: number;
  camp: [number, number] | null;
  yard: boolean; extraYards: number; lastYardAt: number;
  placed: string[];
  /** indexes into `blocks` that have a substation */
  powered: number[];
  lineTried: number;
  /** heard "waiting for builders" */
  told: boolean;
}

type BotPlayer = Omit<Player, 'plan'> & { plan?: BotPlan };

const W = 16;
const hashOf = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

/** The plan's blocks round the road end (hx, hy), in the order bot F buys them, mirrored north to south when flip is -1. */
function planBlocks(hx: number, hy: number, flip: 1 | -1): Block[] {
  const rel = ['Z', 'R', 'Z', 'Z', 'R', 'Z', 'Z', 'R', 'Z'];
  const mk = (dy: number, dx = 0): Block => {
    const y0 = hy + (flip === 1 ? dy : -dy - 8), x0 = hx + dx; // the pattern reads the same both ways, so a mirrored block is the pattern again
    return { x0, y0, bought: false, rows: rel.map((r, i) => ({ y: y0 + i, r })).filter((o) => o.r === 'Z').map((o) => ({ y: o.y, zone: null })), roadRows: rel.map((r, i) => (r === 'R' ? y0 + i : NaN)).filter((y) => !Number.isNaN(y)) };
  };
  return [mk(-3), mk(6), mk(-12), mk(15), mk(-21),
    mk(6, -W), mk(-12, -W), mk(15, -W), mk(-21, -W),
    mk(-3, W), mk(6, W), mk(-12, W), mk(15, W), mk(-21, W), mk(-30), mk(-30, W),
    mk(-3, 2 * W), mk(6, 2 * W), mk(-12, 2 * W), mk(15, 2 * W), mk(-21, 2 * W), mk(24), mk(24, W)];
}

// bot F's technology list (docs/ranks.md section 3; Electrification with Masonry, docs/utilities.md)
const ORDER = ['zon1', 'con1', 'ut1', 'civ1', 'cul1', 'zon2', 'tr1', 'civ2', 'cul2', 'zon3', 'con2', 'tr2', 'tr3', 'tr5', 'civ3'];
const BUY = new Set(['zon1', 'con1', 'ut1', 'civ1', 'cul1', 'zon2', 'tr1', 'civ2', 'cul2', 'zon3', 'con2', 'civ3', 'tr2', 'tr5']);
const LATE = new Set(['tr2', 'tr3', 'tr5']);

export class BotMayor {
  private onMsg: ((d: string) => void) | null = null;
  private open = false;
  /** what the server said in answer to the move being made (handlers run inside send, so they are there at once) */
  private toasts: { kind: string; msg: string }[] = [];
  private goal: string | null = null;
  moves = 0;

  constructor(private game: Game, readonly id: string, readonly name: string) {}

  private get p(): BotPlayer | undefined { return this.game.world.players.get(this.id) as BotPlayer | undefined; }
  private get now() { return this.game.world.tick / TICKS_PER_DAY; }

  /** Take a seat in the world. False when it has no room (every charter is spoken for). */
  join(): boolean {
    const self = this;
    const conn: Conn = {
      get open() { return self.open; },
      send: (d) => this.recv(d),
      close: () => { this.open = false; },
      onMessage: (fn) => { this.onMsg = fn; },
      onClose() {},
    };
    this.open = true;
    if (!this.game.net.addBot(conn, this.id, this.name)) { this.open = false; return false; }
    const p = this.p!, w = this.game.world;
    if (!p.plan) {
      const home = w.charterOf(this.id)?.home ?? w.home ?? [0, 0], h = hashOf(this.id);
      const flip = h & 1 ? 1 : -1, pace = BOT_PACES[(h >>> 1) % BOT_PACES.length], cap = [5, 7, 9, 12, 16, 23][(h >>> 4) % 6];
      p.plan = {
        v: 1, style: { flip, pace, cap }, blocks: planBlocks(home[0], home[1], flip), nextBlock: 0,
        t0: this.now, nextAt: w.tick + 1 + (h % 7), moves: 0, camp: null, yard: false, extraYards: 0, lastYardAt: 0, placed: [], powered: [], lineTried: 0, told: false,
      };
    }
    return true;
  }
  get joined() { return this.open; }

  /** Only what a move needs is read: the answers to it, the goal card's step, and the builders' notice. */
  private recv(d: string) {
    if (d.startsWith('{"t":"toast"')) { const m = JSON.parse(d) as { kind: string; msg: string }; this.toasts.push({ kind: m.kind, msg: m.msg }); if (/waiting for builders/.test(m.msg) && this.p?.plan) this.p.plan.told = true; }
    else if (d.startsWith('{"t":"goals"')) { const m = JSON.parse(d) as { goals?: { active?: string } | null }; this.goal = m.goals?.active ?? null; }
  }
  private send(m: ClientMsg) { this.toasts.length = 0; this.onMsg?.(JSON.stringify(m)); }
  private build(tool: string, tiles: [number, number][]) { this.send({ t: 'build', tool: tool as Tool, tiles }); }
  private refused() { return this.toasts.some((t) => t.kind === 'error'); }

  /** Once a game loop: make a move when one is due. Errors stay in the bot: a broken plan must never stop the world. */
  tick() {
    const p = this.p, w = this.game.world;
    if (!this.open || !p?.plan || w.tick < p.plan.nextAt) return;
    p.plan.nextAt = w.tick + p.plan.style.pace * TICKS_PER_HOUR;
    if (p.admin) return; // in administration the server refuses building anyway (sim/finance.ts): it waits for the books to mend
    try { this.move(p, p.plan); } catch (e) { console.error(`bot ${this.name}: move failed`, e); }
    p.plan.moves++; this.moves++;
  }

  // ---- what it reads --------------------------------------------------------------------------------------------------

  private sum(k: 'sites' | 'population') { let n = 0; for (const q of this.game.world.parcels.values()) if (q.owner === this.id) n += q.stats?.[k] ?? 0; return n; }
  private rect(x: number, y: number, w: number, h: number): [number, number][] { const o: [number, number][] = []; for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) o.push([i, j]); return o; }
  private allMine(x: number, y: number, w: number, h: number) {
    const world = this.game.world;
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) if (world.parcelAt(i, j)?.owner !== this.id) return false;
    return true;
  }
  private rankWants(need: string) {
    const r = this.game.net.ranks?.check(this.game.world.players.get(this.id)!).msg.rank;
    if (!r || !RANKS[r.rank + 1]) return false;
    return rankNeeds(r.rank + 1, true).some((q, i) => q.id === need && (r.have[i] ?? 0) < q.target);
  }
  private ready(p: BotPlayer) {
    const owned = new Set(p.tech);
    return TECH.filter((t) => !owned.has(t.id) && t.requires.every((r) => owned.has(r)) && ((p.progress as unknown as Record<string, number>)[t.condition.counter] ?? 0) >= t.condition.min);
  }

  // ---- the moves (bot F's, in its order) ----------------------------------------------------------------------------------

  private move(p: BotPlayer, s: BotPlan) {
    if (s.moves === 0) {
      this.buyBlock(p, s);
      this.camp(p, s);
      for (const r of s.blocks[0].rows) { this.build('res', this.rect(s.blocks[0].x0 + 1, r.y, W - 1, 1)); r.zone = 'res'; }
      return;
    }
    if (!s.camp && (this.goal === 'camp' || s.moves < 4)) this.camp(p, s);
    this.services(p, s);
    this.yard(p, s);
    this.tech(p, s);
    this.power(p, s);
    this.busLine(p, s);
    if (s.blocks.filter((k) => k.bought).every((k) => k.rows.every((r) => r.zone))) this.buyBlock(p, s);
    this.zoneNext(p, s);
  }

  private buyBlock(p: BotPlayer, s: BotPlan): boolean {
    const blk = s.blocks[s.nextBlock];
    if (!blk || s.nextBlock >= s.style.cap || !this.allMine(blk.x0, blk.y0, W, 9)) return false; // a frontier's land comes with rank: wait for the ring
    blk.bought = true; s.nextBlock++;
    const tiles: [number, number][] = [];
    for (const y of blk.roadRows) for (let x = blk.x0; x < blk.x0 + W; x++) tiles.push([x, y]);
    const ys = s.blocks.filter((k) => k.bought && k.x0 === blk.x0).flatMap((k) => k.roadRows);
    for (let y = Math.min(...ys); y <= Math.max(...ys); y++) if (!blk.roadRows.includes(y)) tiles.push([blk.x0, y]);
    this.build('road', tiles);
    // water in the charter can part a block's streets from the town (the road tool lays no bridge unasked): a block no road
    // reaches is left as it is, its rows marked so nothing is zoned where nobody could get to, and the plan moves on
    const home = this.game.world.charterOf(this.id)?.home ?? this.game.world.home;
    const reached = !home || blk.roadRows.some((y) => isRoad(this.game.world.getTile(blk.x0 + 1, y)) && !!pathBetween(this.game.world, home[0], home[1], blk.x0 + 1, y));
    if (!reached) for (const r of blk.rows) r.zone ??= 'cut';
    return true;
  }

  private zoneRowFor(p: BotPlayer, s: BotPlan): string {
    const owned = new Set(p.tech), jobs: string[] = [];
    if (owned.has('zon1')) jobs.push('com', 'com');
    if (owned.has('zon2')) jobs.push('ind');
    if (owned.has('zon3')) jobs.push('off');
    const zoned = s.blocks.flatMap((k) => k.rows).filter((r) => r.zone && r.zone !== 'svc' && r.zone !== 'cut');
    const nRes = zoned.filter((r) => r.zone === 'res').length, nJob = zoned.length - nRes;
    if (!jobs.length) return 'res';
    return nJob < nRes * 0.7 ? jobs[nJob % jobs.length] : 'res';
  }
  private zoneNext(p: BotPlayer, s: BotPlan): boolean {
    if (p.money < 800) return false;
    const zonedRows = s.blocks.flatMap((k) => k.rows).filter((r) => r.zone && r.zone !== 'svc' && r.zone !== 'cut');
    const firstJob = this.zoneRowFor(p, s) !== 'res' && zonedRows.every((r) => r.zone === 'res');
    if (!firstJob && this.sum('sites') > 24) return false; // let the builders catch up
    const resTiles = zonedRows.filter((r) => r.zone === 'res').length * W;
    if (zonedRows.length >= 6 && this.sum('population') < 0.5 * 4 * resTiles && this.zoneRowFor(p, s) === 'res') return false;
    for (const blk of s.blocks) {
      if (!blk.bought) continue;
      const row = blk.rows.find((r) => !r.zone);
      if (!row) continue;
      const z = this.zoneRowFor(p, s);
      if (p.money < W * ZONE_COST + 500) return false;
      this.build(z, this.rect(blk.x0 + 1, row.y, W - 1, 1));
      row.zone = z;
      return true;
    }
    return false;
  }

  /** A free tile on a row kept for services, turning the last unzoned row of the newest block into one when there is none. */
  private freeTile(s: BotPlan): [number, number] | null {
    const w = this.game.world;
    for (const blk of s.blocks) {
      if (!blk.bought) continue;
      for (const r of blk.rows) {
        if (r.zone !== 'svc') continue;
        for (let x = blk.x0 + 1; x < blk.x0 + W - 1; x++) { const t = w.getTile(x, r.y); if (!isRoad(t) && zoneOf(t) === 0 && !w.auxAt(x, r.y)) return [x, r.y]; }
      }
    }
    for (const blk of [...s.blocks].reverse()) {
      if (!blk.bought) continue;
      for (const r of [...blk.rows].reverse()) { if (r.zone) continue; r.zone = 'svc'; return [blk.x0 + 1, r.y]; }
    }
    return null;
  }

  private yard(p: BotPlayer, s: BotPlan) {
    if (s.yard && s.extraYards < 8 && this.sum('sites') > 20 && p.money > 700 && this.now - s.lastYardAt >= 1) {
      const ft = this.freeTile(s);
      if (ft) { this.build('yard', [ft]); s.extraYards++; s.lastYardAt = this.now; }
    }
    if (s.yard) return;
    const told = s.told || this.goal === 'yard';
    if (!told && (this.now - s.t0 < 1.0 || this.sum('sites') < 20 || (p.progress.built ?? 0) > 0 || p.money < 1500)) return;
    const ft = this.freeTile(s); if (!ft) return;
    this.build('handyman', [ft]);
    s.yard = true;
  }

  private tech(p: BotPlayer, s: BotPlan) {
    const owned = new Set(p.tech);
    // Electrification once Masonry is in: before that nothing needs power
    const ts = this.ready(p).filter((t) => BUY.has(t.id) && !(LATE.has(t.id) && this.now - s.t0 < 6) && (t.id !== 'ut1' || owned.has('con1'))).sort((a, c) => ORDER.indexOf(a.id) - ORDER.indexOf(c.id));
    for (const t of ts) {
      if (p.money - t.cost < 700) continue;
      this.send({ t: 'unlock', id: t.id });
    }
  }

  private services(p: BotPlayer, s: BotPlan) {
    const owned = new Set(p.tech);
    for (const [tid, tool, cost] of [['civ1', 'policebox', 150], ['civ1', 'firepost', 220], ['cul1', 'library', 450]] as const) {
      if (!owned.has(tid) || s.placed.includes(tool)) continue;
      if (p.money < cost + ((this.goal === 'cover' || this.rankWants('cover')) && tid === 'civ1' ? 150 : 1200)) continue;
      const ft = this.freeTile(s); if (!ft) continue;
      this.build(tool, [ft]);
      s.placed.push(tool);
    }
    if (!s.placed.includes('park') && ((p.progress.housed ?? 0) >= 40 || this.goal === 'leisure') && p.money > 300) {
      const ft = this.freeTile(s);
      if (ft) { this.build('citypark', [ft]); s.placed.push('park'); }
    }
  }

  /** A substation by each zoned block's connector road once Masonry and Electrification are in, one a move (docs/utilities.md 3.4). */
  private power(p: BotPlayer, s: BotPlan) {
    if (!p.tech.includes('ut1') || !p.tech.includes('con1') || p.money < 900 + 700) return;
    const w = this.game.world;
    for (let i = 0; i < s.blocks.length; i++) {
      const blk = s.blocks[i];
      if (!blk.bought || s.powered.includes(i) || !blk.rows.some((r) => r.zone && r.zone !== 'svc' && r.zone !== 'cut')) continue;
      s.powered.push(i);
      for (const rel of [3, 5, 2, 6]) {
        const x = blk.x0 + 1, y = blk.y0 + rel, t = w.getTile(x, y);
        if (isRoad(t)) continue;
        const row = blk.rows.find((r) => r.y === y);
        if (row?.zone === 'svc' && zoneOf(t) !== 0) continue; // a service stands there already
        if (zoneOf(t) !== 0) this.build('bulldoze', [[x, y]]);
        this.build('substation', [[x, y]]);
        if (!this.refused()) return;
      }
    }
  }

  private busLine(p: BotPlayer, s: BotPlan) {
    if (s.lineTried >= 3 || !p.tech.includes('tr5') || p.money < 600) return;
    s.lineTried++;
    const stops: { x: number; y: number }[] = [];
    for (let i = 0; i < 2; i++) {
      const ft = this.freeTile(s); if (!ft) return;
      this.build('busstop', [ft]);
      if (!this.refused()) stops.push({ x: ft[0], y: ft[1] });
    }
    if (stops.length < 2) return;
    this.send({ t: 'line', op: 'save', line: { stops, loop: false, vehicles: 1, number: 1, colour: 0xff8800 } } as ClientMsg);
    if (this.toasts.some((t) => /saved/.test(t.msg))) s.lineTried = 99;
  }

  /** The pioneer camp beside the first street: it brings the first settlers through the gate at once (docs/first-five.md). */
  private camp(p: BotPlayer, s: BotPlan) {
    const blk = s.blocks[0];
    if (s.camp || !blk.bought) return;
    for (const dx of [2, 5, 8]) {
      const door: [number, number] = [blk.x0 + dx, blk.roadRows[0] + 1];
      const before = p.money;
      this.build('camp', [door]);
      if (p.money < before) { s.camp = door; return; }
    }
  }
}

/** Names for the server's mayors, in the order they are taken. A bot is always listed as one: these only tell them apart. */
const BOT_NAMES = ['Hazel', 'Rowan', 'Marlow', 'Tamsin', 'Edmund', 'Odette', 'Linus', 'Greta', 'Barnaby', 'Petra', 'Silas', 'Wren', 'Ottilie', 'Casper', 'Juno', 'Alder',
  'Fenna', 'Hugo', 'Isolde', 'Jory', 'Kester', 'Lowen', 'Merryn', 'Nesta', 'Orrin', 'Perran', 'Quill', 'Rhosyn', 'Sorrel', 'Tobias', 'Una', 'Verity'];
export const botId = (i: number) => `bot-${BOT_NAMES[i % BOT_NAMES.length].toLowerCase()}${i >= BOT_NAMES.length ? `-${Math.floor(i / BOT_NAMES.length) + 1}` : ''}`;
export const botName = (i: number) => `${BOT_NAMES[i % BOT_NAMES.length]}${i >= BOT_NAMES.length ? ` ${Math.floor(i / BOT_NAMES.length) + 1}` : ''}`;

/**
 * The server's mayors as a group: `count` of them are seated when the world starts (those already in a loaded world
 * take their seats again and carry on), and each gets its turn once a game loop. A bot left over from a start with
 * more of them stays in the world as a town with nobody at the desk.
 */
/**
 * Game hours between a bot's moves, one per bot by its name. A game hour is 20 s at 1x, so a bot does one thing (a
 * row zoned, a building placed, a block bought) every two to four minutes: slower than a person, on purpose. They
 * are there as neighbours, not as the pace to keep up with.
 */
export const BOT_PACES = [6, 9, 12];

export class Bots {
  readonly list: BotMayor[] = [];
  constructor(private game: Game, private count: number) {}

  /** Seat the bots. Returns how many joined (fewer than asked when the world has no room, or is no universe). */
  start(): number {
    const w = this.game.world;
    if (!w.universe || w.start !== 'frontier') return 0;
    for (let i = 0; i < this.count; i++) {
      const b = new BotMayor(this.game, botId(i), botName(i));
      if (b.join()) this.list.push(b);
    }
    return this.list.length;
  }
  /**
   * Once a loop. The bots are company for people, so they only make moves while a person is in the world as a mayor
   * (Net.mayorsOn): with nobody on they sit still, and their towns live on as an absent person's would. `always` is
   * the head start (index.ts BOT_HEADSTART), which is played before anyone can be let in.
   */
  tick(always = false) { if (!always && !this.game.net.mayorsOn) return; for (const b of this.list) b.tick(); }
}
