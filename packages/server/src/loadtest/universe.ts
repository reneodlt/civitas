/**
 * Universe probe (docs/multiplayer.md): how the shared world of many charters plays, and what it costs. Headless and in
 * process, no sockets, nothing saved. It changes nothing in the game: whatever it needs to hear (what the server refused,
 * when a loop ran) it takes by wrapping connections and the game's own loop from outside.
 *
 *   npx tsx packages/server/src/loadtest/universe.ts newcomer 1-6 [solo first late aged]
 *       Does a newcomer's game still play as tuned? Bot F (botf.ts) stands in for a person, 180 real minutes at 1x, on
 *       world seed n with Math.random seeded n, ten ticks a loop. solo: a plain single frontier (the baseline, as
 *       loadtest/ranks.ts plays it). first: the first person in a universe for 8 with no bots. late: joining a universe
 *       for 8 whose 4 bots have played 6 game days, and go on playing. aged: as late with no bots, so whatever comes of
 *       joining an old world rather than of the neighbours shows here.
 *   npx tsx packages/server/src/loadtest/universe.ts bots <bots> <max> <days> [seed]
 *       The bot towns on their own, one tick a loop: how each grows, what the server refused them, who works in whose
 *       town, who is on the regional road, milliseconds a tick, the save's size and the wall time of a head start.
 *   npx tsx packages/server/src/loadtest/universe.ts table <file>
 *       The newcomer tables again, from the JSON lines of earlier runs (OUT=<file> appends one line a run).
 *
 * MINS=60 shortens a newcomer run, WORLD=424242 plays every seed on one map (as docs/ranks.md section 3 does), LOG=1
 * prints bot F's purchases, REAL_CLOCK=1 leaves Date.now alone. Otherwise Date.now runs at 200 ms a loop, as on a server:
 * the only thing in the game that reads it is the limit on how fast one connection may send intents (net.ts RATE), and a
 * bot playing three hours in a minute must meet it as a person would, not a hundred times as often.
 */
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RANKS, TICKS_PER_DAY, TICKS_PER_HOUR, TICK_MS, CitizenState, LifeStage, VehicleKind, Zone, capacityOf, mulberry32, townAt, townCount, universeRows, slotRow,
  TRUNK_X, rankNeeds, parseKey, type UniverseDef,
} from '@msimcity/shared';
import { World } from '../world';
import { seedFrontier } from '../seed';
import { createGame, type Game } from '../game';
import { snapshotOf } from '../snapshot';
import { Bots, type BotPlan } from '../bots';
import { PHASES } from '../perf/phases';
import { playF } from './botf';
import type { Conn } from '../transport';

const PITCH = 112, HEADSTART_DAYS = 6;
const REAL_CLOCK = process.env.REAL_CLOCK === '1';
const OUT = process.env.OUT;
const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-GB')}`;
const quantile = (v: number[], q: number) => { if (!v.length) return NaN; const a = [...v].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(q * a.length))]; };
const median = (v: number[]) => { if (!v.length) return NaN; const a = [...v].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
const r1 = (n: number) => Math.round(n * 10) / 10;
const pad = (s: string | number, n: number) => String(s).padStart(n);
const say = (s = '') => console.log(s);
function table(head: string[], rows: (string | number)[][]) {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  say(head.map((h, i) => (i ? pad(h, w[i]) : h.padEnd(w[i]))).join('  '));
  for (const r of rows) say(r.map((c, i) => (i ? pad(c, w[i]) : String(c).padEnd(w[i]))).join('  '));
  say();
}
/** Which code this was: the tree is being edited while the probe runs, so runs are only compared on the same mark. */
function codeMark() {
  const here = dirname(fileURLToPath(import.meta.url)), h = createHash('sha1');
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { if (e.isDirectory()) { if (e.name !== 'loadtest') walk(join(d, e.name)); } else if (e.name.endsWith('.ts')) h.update(e.name).update(readFileSync(join(d, e.name))); } };
  walk(join(here, '..')); walk(join(here, '../../../shared/src'));
  return h.digest('hex').slice(0, 8);
}

// ---- the world, and what is listened to ----------------------------------------------------------------------------

/** What one connection asked for and was refused. */
interface Ear { sent: Map<string, number>; refused: Map<string, { n: number; first: string; asked: Set<string> }>; idle: Map<string, number>; lastWorked: number }
const ear = (): Ear => ({ sent: new Map(), refused: new Map(), idle: new Map(), lastWorked: 0 });
const bump = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

/**
 * Listen on a connection before the server has it: every intent by tool, every refusal by its words (numbers taken out),
 * and the building intents that cost nothing and were told nothing, which is a refusal without a reason.
 */
function listen(conn: Conn, e: Ear, game: Game, id: string, days = 0): Conn {
  let asked = '', refusals = 0;
  const shift = (d: string) => { // a late joiner's bot F reads its day from here: it plays by its own first day (its late technologies wait for day 6)
    if (!days || !(d.startsWith('{"t":"welcome"') || d.startsWith('{"t":"stats"'))) return d;
    const m = JSON.parse(d) as { day: number }; m.day -= days; return JSON.stringify(m);
  };
  return {
    get open() { return conn.open; },
    send(d) {
      if (d.startsWith('{"t":"toast"')) {
        const m = JSON.parse(d) as { kind: string; msg: string };
        if (m.kind === 'error') {
          refusals++;
          const k = m.msg.replace(/-?\d[\d,.]*/g, '#').slice(0, 150), r = e.refused.get(k) ?? { n: 0, first: m.msg, asked: new Set<string>() };
          r.n++; r.asked.add(asked || 'not in answer to an intent'); e.refused.set(k, r);
        }
      }
      conn.send(shift(d));
    },
    close: (c, r) => conn.close(c, r),
    onMessage: (fn) => conn.onMessage((d) => {
      const m = JSON.parse(d) as { t: string; tool?: string; id?: string };
      const p = game.world.players.get(id), was = p?.money ?? 0, r0 = refusals;
      asked = m.t === 'build' ? `build ${m.tool}` : m.t === 'unlock' ? `unlock ${m.id}` : m.t;
      bump(e.sent, asked);
      fn(d);
      if (p && p.money !== was) e.lastWorked = game.world.tick;
      else if (p && m.t === 'build' && refusals === r0) bump(e.idle, asked);
      asked = '';
    }),
    onClose: (fn) => conn.onClose(fn),
  };
}

interface Setup { world: World; game: Game; accept: (c: Conn) => void; bots: Bots | null; ears: Map<string, Ear>; botMs: { v: number } }
function setup(seed: number, u: UniverseDef | null, bots: number, steps: number): Setup {
  Math.random = mulberry32(seed);
  const world = new World(Number(process.env.WORLD ?? seed), u ?? undefined);
  seedFrontier(world);
  let accept: ((c: Conn) => void) | null = null;
  const game = createGame(world, { onConnection: (fn) => { accept = fn; } }, { devTools: false, sandbox: false, ...(bots ? { bots } : {}) }, steps);
  const ears = new Map<string, Ear>();
  const add = game.net.addBot.bind(game.net);
  game.net.addBot = (conn, id, name) => { const e = ear(); ears.set(id, e); return add(listen(conn, e, game, id), id, name); };
  if (!REAL_CLOCK) { let clock = 1_700_000_000_000; Date.now = () => clock; const loop = game.loop; game.loop = () => { clock += TICK_MS; return loop(); }; }
  const b = bots ? new Bots(game, bots) : null, botMs = { v: 0 };
  if (b) { // whoever drives the loop (bot F does, for its own game), the bots get their turn after it, as in index.ts (`true`: with nobody on as well, as in its head start)
    const seated = b.start();
    if (seated !== bots) throw new Error(`only ${seated} of ${bots} bots were seated`);
    const loop = game.loop;
    game.loop = () => { const ms = loop(), t0 = performance.now(); b.tick(true); botMs.v = performance.now() - t0; return ms; };
  }
  return { world, game, accept: accept!, bots: b, ears, botMs };
}

// ---- who lives and works where -------------------------------------------------------------------------------------

interface Town {
  people: number; adults: number; employed: number; idle: number; jobs: number; filled: number;
  /** residents who work in another town, and jobs here held by another town's residents */
  away: number; guests: number;
  /** newcomers on their way in from another town's gate */
  farGate: number; arriving: number;
}
interface Census { towns: Town[]; tiles: number[]; hours: number[]; walkers: number; spread: Map<string, number> }
/** Every town's people and jobs, and everybody whose work is in a different town: how far, and how long door to door. */
function census(world: World, u: UniverseDef): Census {
  const towns: Town[] = Array.from({ length: townCount(u) }, () => ({ people: 0, adults: 0, employed: 0, idle: 0, jobs: 0, filled: 0, away: 0, guests: 0, farGate: 0, arriving: 0 }));
  const out: Census = { towns, tiles: [], hours: [], walkers: 0, spread: new Map() };
  for (const b of world.buildings.values()) {
    if (b.zone === Zone.Residential || b.zone === Zone.Parking) continue;
    const t = towns[townAt(b.y, u)]; t.jobs += capacityOf(b.id, b.level); t.filled += b.occupants;
  }
  for (const c of world.citizens.values()) {
    const h = townAt(c.hy, u), t = towns[h];
    t.people++;
    if (c.mig === 1) { t.arriving++; if (c.gy !== undefined && townAt(c.gy, u) !== h) t.farGate++; }
    if (c.stage === LifeStage.Adult) { t.adults++; if (!c.job && !c.study && !c.mig) t.idle++; }
    if (!c.job) continue;
    t.employed++;
    const k = townAt(c.wy, u);
    if (k === h) continue;
    t.away++; towns[k].guests++;
    bump(out.spread, `${h}>${k}`);
    if (c.commute) out.tiles.push(c.commute.length / 2 - 1);
    if (c.commuteTicks > 0) out.hours.push(c.commuteTicks / TICKS_PER_HOUR);
    if (!c.car) out.walkers++;
  }
  return out;
}

interface Road { walking: number; driving: number; moving: number; freight: number; visitors: number; other: number; /** the residents among them by errand */ why: Map<string, number> }
/** Everyone on the regional road between the towns at this instant (the crossings with the roads in left out). */
function onTrunk(world: World, u: UniverseDef): Road {
  const o: Road = { walking: 0, driving: 0, moving: 0, freight: 0, visitors: 0, other: 0, why: new Map() };
  const between = (x: number, y: number) => x >= TRUNK_X - 0.3 && x < TRUNK_X + 1.3 && Math.abs(y - 0.5 - Math.round(y / u.pitch) * u.pitch) > 1.5;
  for (const c of world.citizens.values()) {
    if (c.state === CitizenState.Home || c.state === CitizenState.Work || c.state === CitizenState.AtSite || c.state === CitizenState.AtVenue || !between(c.x, c.y)) continue;
    if (c.mig) { o.moving++; continue; }
    if (c.leg?.drive || c.leg?.lift || c.leg?.hail) o.driving++; else o.walking++;
    bump(o.why, c.state === CitizenState.ToSite ? 'to a building site' : c.state === CitizenState.ToVenue ? 'to a venue' : c.state === CitizenState.ToWork ? (c.study ? 'to school' : 'to work') : 'home');
  }
  for (const v of world.vehicles.values()) if (between(v.x, v.y)) { if (v.vkind === VehicleKind.Freight) o.freight++; else if (v.vkind === VehicleKind.Visitor) o.visitors++; else o.other++; }
  return o;
}

/** Who is out at a building site or a venue at this instant (or on the way), and how many of them in another town than the yard's or their home's. */
interface Abroad { builders: number; buildersAway: number; out: number; outAway: number; far: number }
function abroad(world: World, u: UniverseDef, o: Abroad) {
  for (const c of world.citizens.values()) {
    const site = c.state === CitizenState.ToSite || c.state === CitizenState.AtSite ? c.site : null, venue = c.state === CitizenState.ToVenue || c.state === CitizenState.AtVenue ? c.venue : null;
    if (!site && !venue) continue;
    const [, y] = parseKey((site ?? venue)!), from = site ? c.wy : c.hy, gone = townAt(y, u) !== townAt(from, u);
    if (site) { o.builders++; if (gone) o.buildersAway++; } else { o.out++; if (gone) o.outAway++; }
    if (gone) o.far = Math.max(o.far, Math.abs(y - from));
  }
  return o;
}
const trunkTotal = (r: Road) => r.walking + r.driving + r.moving + r.freight + r.visitors + r.other;

// ---- a newcomer's game ---------------------------------------------------------------------------------------------

const SCENES = {
  solo: { what: 'a plain single frontier (the baseline)', u: null, bots: 0, wait: 0 },
  first: { what: 'the first person in a universe for 8, no bots', u: { pitch: PITCH, max: 8 }, bots: 0, wait: 0 },
  late: { what: `joining a universe for 8 after its 4 bots have played ${HEADSTART_DAYS} days`, u: { pitch: PITCH, max: 8 }, bots: 4, wait: HEADSTART_DAYS },
  aged: { what: `joining an empty universe for 8 on day ${HEADSTART_DAYS}`, u: { pitch: PITCH, max: 8 }, bots: 0, wait: HEADSTART_DAYS },
} satisfies Record<string, { what: string; u: UniverseDef | null; bots: number; wait: number }>;
type Scene = keyof typeof SCENES;

interface Sample { min: number; res: number; money: number; rank: number; town: Town }
interface NewcomerRun {
  code: string; scene: Scene; seed: number; world: number; mins: number; slot: number; ups: number[]; low: number; lowAt: number; residents: number; end: number;
  /** the longest stretch with no new high in residents before the City, and when it began (minutes) */
  pause: number; pauseAt: number;
  sent: number; refused: [string, number, string[]][]; idle: [string, number][];
  samples: Sample[]; seconds: number;
  neighbours: { id: string; row: number; atJoin: number; atEnd: number }[];
}

async function newcomer(scene: Scene, seed: number, mins: number, code: string): Promise<NewcomerRun> {
  const { u, bots, wait } = SCENES[scene];
  const s = setup(seed, u, bots, 10), { world, game } = s;
  const def = u ?? { pitch: PITCH, max: 1 }; // one row: the whole of a plain frontier is one town
  const t0 = performance.now(), start = world.tick;
  while (world.tick < start + wait * TICKS_PER_DAY) game.loop();
  const housed = (id: string) => world.players.get(id)?.progress.housed ?? 0;
  const atJoin = new Map([...s.ears.keys()].map((id) => [id, housed(id)]));
  const e = ear(), id = 'gauntlet', samples: Sample[] = [];
  const r = await playF(game, (c) => s.accept(listen(c, e, game, id, wait)), mins, process.env.LOG ? (m, what) => say(`  ${pad(m, 6)}  ${what}`) : undefined, {
    sample: (min) => {
      const p = world.players.get(id)!;
      samples.push({ min, res: p.progress.housed, money: Math.round(p.money), rank: p.ranks?.rank ?? 0, town: census(world, def).towns[townAt(world.charterOf(id)?.home[1] ?? 0, def)] });
    },
  });
  const city = r.ups[3] ?? mins;
  let peak = 0, peakAt = 0, pause = 0, pauseAt = 0;
  for (const q of samples) { if (q.min > city) break; if (q.res > peak) { peak = q.res; peakAt = q.min; } else if (q.min - peakAt > pause) { pause = q.min - peakAt; pauseAt = peakAt; } }
  return {
    code, scene, seed, world: world.seed, mins, slot: world.charterOf(id)?.k ?? -1, ups: r.ups, low: r.low, lowAt: r.lowAt, residents: r.residents, end: Math.round(world.players.get(id)!.money),
    pause, pauseAt, sent: [...e.sent.values()].reduce((a, b) => a + b, 0), refused: [...e.refused].map(([k, v]) => [k, v.n, [...v.asked]]), idle: [...e.idle],
    samples, seconds: Math.round((performance.now() - t0) / 1000),
    neighbours: [...s.ears.keys()].map((q) => ({ id: q, row: slotRow(world.charterOf(q)!.k), atJoin: atJoin.get(q)!, atEnd: housed(q) })),
  };
}

function newcomerTables(runs: NewcomerRun[]) {
  const scenes = (Object.keys(SCENES) as Scene[]).filter((k) => runs.some((r) => r.scene === k));
  const mins = Math.max(...runs.map((r) => r.mins));
  say(`code ${[...new Set(runs.map((r) => r.code))].join(', ')}; ${mins} minutes at 1x, ten ticks a loop`);
  for (const k of scenes) say(`  ${k}: ${SCENES[k].what}`);
  say();
  runs = [...runs].sort((a, b) => scenes.indexOf(a.scene) - scenes.indexOf(b.scene) || a.seed - b.seed);
  table(['run', 'slot', ...RANKS.slice(1).map((r) => r.name), 'low', 'at min', 'residents', 'end cash', 'pause', 'from', 'sent', 'refused', 's'],
    runs.map((r) => [`${r.scene} ${r.seed}`, r.slot, ...RANKS.slice(1).map((_, i) => r.ups[i] ?? '-'), usd(r.low), r.lowAt, r.residents, usd(r.end), r.pause, r.pauseAt, r.sent, r.refused.reduce((a, q) => a + q[1], 0), r.seconds]));
  // a rank not reached counts as later than the end, so a median is not flattered by the runs that never got there
  const cell = (v: number[], f = (n: number) => String(r1(n))) => { const g = (n: number) => (n === Infinity ? `>${mins}` : f(n)); return `${g(median(v))} (${g(Math.min(...v))}-${g(Math.max(...v))})`; };
  const of = (k: Scene) => runs.filter((r) => r.scene === k);
  say('Medians (range):');
  table(['', ...RANKS.slice(1).map((r) => r.name), 'low', 'residents', 'pause'], scenes.map((k) => [`${k}, ${of(k).length} runs`,
    ...RANKS.slice(1).map((_, i) => cell(of(k).map((r) => r.ups[i] ?? Infinity))), cell(of(k).map((r) => r.low), usd), cell(of(k).map((r) => r.residents)), cell(of(k).map((r) => r.pause))]));
  if (scenes.includes('solo') && scenes.length > 1) {
    say('Seed by seed against solo, minutes later (+) or sooner (-), median (range):');
    table(['', ...RANKS.slice(1).map((r) => r.name), 'residents at the end'], scenes.filter((k) => k !== 'solo').map((k) => {
      const pairs = of(k).map((r) => [r, runs.find((q) => q.scene === 'solo' && q.seed === r.seed)] as const).filter((q): q is readonly [NewcomerRun, NewcomerRun] => !!q[1]);
      const d = (v: number[]) => (v.length ? cell(v, (n) => `${n > 0 ? '+' : ''}${r1(n)}`) : '-');
      return [k, ...RANKS.slice(1).map((_, i) => d(pairs.filter(([a, b]) => a.ups[i] !== undefined && b.ups[i] !== undefined).map(([a, b]) => a.ups[i] - b.ups[i]))), d(pairs.map(([a, b]) => a.residents - b.residents))];
    }));
  }
  say('Bot F\'s town through the game, medians: residents; jobs on its land, held by its own people, by other towns\', vacant; its people out of work, and working elsewhere:');
  const marks = [5, 10, 15, 20, 30, 45, 60, 90, 120, 150, 179].filter((m) => m < mins);
  for (const k of scenes) {
    table([k, 'residents', 'jobs', 'own', 'guests', 'vacant', 'idle', 'away', 'far gate', 'cash'], marks.map((m) => {
      const at = of(k).map((r) => r.samples.find((q) => q.min >= m)).filter((q): q is Sample => !!q), md = (f: (q: Sample) => number) => Math.round(median(at.map(f)));
      return [`min ${m}`, md((q) => q.res), md((q) => q.town.jobs), md((q) => q.town.filled - q.town.guests), md((q) => q.town.guests), md((q) => q.town.jobs - q.town.filled), md((q) => q.town.idle), md((q) => q.town.away), md((q) => q.town.farGate), usd(md((q) => q.money))];
    }));
  }
  for (const r of runs) if (r.neighbours.length) say(`${r.scene} ${r.seed}: ${r.neighbours.map((n) => `${n.id} (row ${n.row}) ${n.atJoin} to ${n.atEnd}`).join(', ')} residents`);
  say();
  for (const k of scenes) {
    const m = new Map<string, { n: number; runs: number; asked: Set<string> }>();
    for (const r of of(k)) for (const [w, n, asked] of r.refused) { const q = m.get(w) ?? { n: 0, runs: 0, asked: new Set<string>() }; q.n += n; q.runs++; for (const a of asked) q.asked.add(a); m.set(w, q); }
    say(`${k}: bot F was refused ${[...m.values()].reduce((a, q) => a + q.n, 0)} times`);
    for (const [w, q] of [...m].sort((a, b) => b[1].n - a[1].n)) say(`  ${pad(q.n, 4)} in ${q.runs} runs  "${w}"  (${[...q.asked].join(', ')})`);
  }
}

// ---- the bot towns on their own ------------------------------------------------------------------------------------

interface BotDay { day: number; rank: number; res: number; jobs: number; filled: number; sites: number; money: number; blocks: number; cap: number; pace: number; flip: number; admin: boolean; tech: number; yards: number; rows: string; short: string; quiet: number }
const CHECK = [2, 3, 4, 6, 10, 12, 15, 20];

function botTowns(count: number, max: number, days: number, seed: number, code: string) {
  const u: UniverseDef = { pitch: PITCH, max };
  const s = setup(seed, u, count, 1), { world, game } = s, t0 = world.tick;
  say(`code ${code}; ${count} bots, a universe for ${max}, seed ${seed}, one tick a loop, ${days} game days, nobody connected`);
  say(s.bots!.list.map((b) => `${b.id} on slot ${world.charterOf(b.id)!.k} (row ${slotRow(world.charterOf(b.id)!.k)}, town ${townAt(world.charterOf(b.id)!.home[1], u)})`).join(', '));
  say();
  const book = new Map<string, BotDay[]>(s.bots!.list.map((b) => [b.id, []]));
  const roads: { day: number; hour: number; r: Road }[] = [], trips = new Map<number, Abroad>();
  const censuses = new Map<number, Census>(), cost: (string | number)[][] = [], phaseRows: (string | number)[][] = [], wall = new Map<number, number>();
  let ms: number[] = [], botMs: number[] = [], phases = new Float64Array(PHASES.length), total = 0;
  /** the zones of the rows it has bought, e.g. "6r 2c 1s 1-" (s: kept for services, -: nothing yet) */
  const rowsOf = (plan: BotPlan) => { const m = new Map<string, number>(); for (const k of plan.blocks) if (k.bought) for (const r of k.rows) bump(m, r.zone ? r.zone[0] : '-'); return [...m].map(([k, n]) => `${n}${k}`).join(' '); };
  /** what the next rank still wants */
  const shortOf = (id: string) => {
    const p = world.players.get(id)!, rk = game.net.ranks?.check(p).msg.rank;
    return rk ? rankNeeds(rk.rank + 1, true).map((q, i) => (rk.have[i] < q.target ? `${q.id} ${rk.have[i]}/${q.target}` : '')).filter(Boolean).join(', ') : '';
  };
  const note = (day: number) => {
    const c = census(world, u);
    if (CHECK.includes(day) || day === days) censuses.set(day, c);
    for (const b of s.bots!.list) {
      const p = world.players.get(b.id)!, plan = p.plan as BotPlan, mine = [...world.parcels.values()].filter((q) => q.owner === b.id), sum = (k: 'jobs' | 'employed' | 'sites') => mine.reduce((a, q) => a + q.stats[k], 0);
      book.get(b.id)!.push({
        day, rank: p.ranks?.rank ?? 0, res: p.progress.housed, jobs: sum('jobs'), filled: sum('employed'), sites: sum('sites'), money: Math.round(p.money), blocks: plan.nextBlock, cap: plan.style.cap, pace: plan.style.pace, flip: plan.style.flip,
        admin: !!p.admin, tech: p.tech.length, yards: (plan.yard ? 1 : 0) + plan.extraYards, rows: rowsOf(plan), short: shortOf(b.id), quiet: r1((world.tick - s.ears.get(b.id)!.lastWorked) / TICKS_PER_DAY),
      });
    }
  };
  for (let i = 1; i <= days * TICKS_PER_DAY; i++) {
    const dt = game.loop();
    ms.push(dt); botMs.push(s.botMs.v); total += dt + s.botMs.v;
    const last = game.perf.last(); if (last) for (let k = 0; k < phases.length; k++) phases[k] += last.phases[k];
    if (i % TICKS_PER_HOUR === 0) roads.push({ day: Math.ceil(i / TICKS_PER_DAY), hour: ((world.tick % TICKS_PER_DAY) / TICKS_PER_HOUR) | 0, r: onTrunk(world, u) });
    if (i % TICKS_PER_HOUR === 0) { const d = Math.ceil(i / TICKS_PER_DAY); trips.set(d, abroad(world, u, trips.get(d) ?? { builders: 0, buildersAway: 0, out: 0, outAway: 0, far: 0 })); }
    if (i % TICKS_PER_DAY) continue;
    const day = i / TICKS_PER_DAY;
    note(day); wall.set(day, total / 1000);
    if ([3, 5, 6, 10, 15, 20].includes(day) || day === days) {
      cost.push([`day ${day}`, world.citizens.size, median(ms).toFixed(2), quantile(ms, 0.95).toFixed(2), Math.max(...ms).toFixed(1), quantile(botMs, 0.99).toFixed(2), (total / 1000).toFixed(1)]);
      const all = phases.reduce((a, b) => a + b, 0);
      phaseRows.push([`day ${day}`, ...PHASES.map((_, k) => `${Math.round((100 * phases[k]) / all)}%`)]);
      console.error(`day ${day}: ${world.citizens.size} citizens, ${(total / 1000).toFixed(0)} s`);
    }
    ms = []; botMs = []; phases = new Float64Array(PHASES.length);
  }
  world.tick === t0 + days * TICKS_PER_DAY || say(`(the clock ran to tick ${world.tick})`);

  say('Each bot\'s town (quiet: game days since an intent of its last changed anything):');
  for (const b of s.bots!.list) {
    const d = book.get(b.id)!, { cap, pace, flip } = d[0];
    table([`${b.id} cap ${cap} pace ${pace} flip ${flip}`, 'rank', 'residents', 'jobs', 'filled', 'lots waiting', 'cash', 'blocks', 'rows', 'yards', 'tech', 'quiet', 'next rank wants'],
      d.filter((q) => CHECK.includes(q.day) || q.day === days).map((q) => [`day ${q.day}`, RANKS[q.rank].name, q.res, q.jobs, q.filled, q.sites, usd(q.money), `${q.blocks}/${q.cap}`, q.rows, q.yards, q.tech, q.quiet, `${q.admin ? 'IN ADMINISTRATION; ' : ''}${q.short || '-'}`]));
  }
  say('Stalls (three days or more with no new high in residents while below the cap), administration, and idle money:');
  let flagged = 0;
  for (const b of s.bots!.list) {
    const d = book.get(b.id)!;
    let peak = 0, at = 0; const flag = (what: string) => { flagged++; say(`  ${b.id}: ${what}`); };
    const spans: string[] = [];
    for (let i = 0; i < d.length; i++) {
      const q = d[i], next = d[i + 1];
      if (q.res > peak) { peak = q.res; at = q.day; }
      if (q.day - at >= 3 && q.blocks < q.cap && (!next || next.res > peak)) spans.push(`day ${at} to ${q.day} at ${peak} residents (${q.blocks} of ${q.cap} blocks, ${usd(q.money)}, ${q.sites} lots waiting, wants ${q.short || 'nothing'})`);
    }
    if (spans.length) flag(`stalled ${spans.join('; ')}`);
    const adm = d.filter((q) => q.admin); if (adm.length) flag(`in administration on days ${adm.map((q) => q.day).join(', ')}`);
    const z = d[d.length - 1]; if (z.quiet >= 2 && z.money > 5000) flag(`did nothing for the last ${z.quiet} days with ${usd(z.money)} in the bank (${z.blocks} of ${z.cap} blocks)`);
  }
  if (!flagged) say('  none');
  say();

  const refused = new Map<string, { n: number; first: string; who: Set<string>; asked: Set<string> }>(), sent = new Map<string, number>(), idle = new Map<string, number>();
  for (const [id, e] of s.ears) {
    for (const [k, r] of e.refused) { const q = refused.get(k) ?? { n: 0, first: r.first, who: new Set<string>(), asked: new Set<string>() }; q.n += r.n; q.who.add(id); for (const a of r.asked) q.asked.add(a); refused.set(k, q); }
    for (const [k, n] of e.sent) bump(sent, k, n);
    for (const [k, n] of e.idle) bump(idle, k, n);
  }
  say(`The bots sent ${[...sent.values()].reduce((a, b) => a + b, 0)} intents (${[...sent].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')})`);
  say(`Refused ${[...refused.values()].reduce((a, q) => a + q.n, 0)}:`);
  for (const [, q] of [...refused].sort((a, b) => b[1].n - a[1].n)) say(`  ${pad(q.n, 4)}  "${q.first}"  asked: ${[...q.asked].join(', ')}; ${q.who.size} bots`);
  say(`Building intents that cost nothing and got no word: ${[...idle].map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
  say();

  const [row0] = universeRows(u), name = (t: number) => world.charters.find((c) => slotRow(c.k) === t + row0)?.owner ?? '(nobody)';
  for (const [day, c] of censuses) {
    if (![6, 12, 20, days].includes(day)) continue;
    say(`Day ${day}: who works where`);
    table(['town', 'people', 'adults', 'jobs', 'filled', 'vacant', 'employed', 'out of work', 'work elsewhere', 'jobs held by others', 'arriving', 'by a far gate'],
      c.towns.map((t, i) => [`${i} ${name(i)}`, t.people, t.adults, t.jobs, t.filled, t.jobs - t.filled, t.employed, t.idle, t.away, t.guests, t.arriving, t.farGate]).filter((r) => r[1] || r[3]));
    const n = c.towns.reduce((a, t) => a + t.away, 0), all = c.towns.reduce((a, t) => a + t.employed, 0);
    say(`  ${n} of ${all} workers cross towns (${all ? r1((100 * n) / all) : 0}%), ${c.walkers} of them with no car; path ${c.tiles.length ? `median ${median(c.tiles)}, longest ${Math.max(...c.tiles)} tiles` : '-'}; door to door ${c.hours.length ? `median ${r1(median(c.hours))}, longest ${r1(Math.max(...c.hours))} game hours` : '-'}; ${[...c.spread].map(([k, v]) => `${k} ${v}`).join(', ')}`);
    say();
  }
  say('On the regional road between towns, counted every game hour of the day:');
  table(['', 'mean', 'most', 'at hour', 'walking', 'driving', 'moving house', 'freight', 'visitors', 'other'], [2, 4, 6, 10, 12, 15, 20, days].filter((d, i, a) => d <= days && a.indexOf(d) === i).map((d) => {
    const h = roads.filter((q) => q.day === d), top = h.reduce((a, q) => (trunkTotal(q.r) > trunkTotal(a.r) ? q : a), h[0]), mean = (f: (r: Road) => number) => r1(h.reduce((a, q) => a + f(q.r), 0) / h.length);
    return [`day ${d}`, mean(trunkTotal), trunkTotal(top.r), top.hour, mean((r) => r.walking), mean((r) => r.driving), mean((r) => r.moving), mean((r) => r.freight), mean((r) => r.visitors), mean((r) => r.other)];
  }));
  const why = new Map<string, number>(); for (const q of roads) for (const [k, n] of q.r.why) bump(why, k, n / roads.length);
  say(`Residents on it by errand, a mean instant over the whole run: ${[...why].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${r1(n)}`).join(', ') || 'none'}`);
  say();
  say('Builders at or going to a site, and people at or going to a venue, a mean instant of the day; away: in another town than their yard or home:');
  table(['', 'builders', 'away', '%', 'out', 'away', '%', 'furthest, rows of tiles'], [...trips].filter(([d]) => [2, 3, 4, 6, 10, 12, 15, 20, days].includes(d)).map(([d, t]) => [`day ${d}`, r1(t.builders / 24), r1(t.buildersAway / 24), t.builders ? r1((100 * t.buildersAway) / t.builders) : '-', r1(t.out / 24), r1(t.outAway / 24), t.out ? r1((100 * t.outAway) / t.out) : '-', t.far]));
  say('Milliseconds a simulation tick with its flush, over the game day that ended then (bots: the 99th percentile of all their moves in a tick; wall: seconds of ticks since the start):');
  table(['', 'citizens', 'median', 'p95', 'max', 'bots p99', 'wall s'], cost);
  say('Where the tick goes:'); table(['', ...PHASES], phaseRows);
  say(`Head start: ${[3, 6, 10].filter((d) => wall.has(d)).map((d) => `${d} days in ${wall.get(d)!.toFixed(1)} s (${s.bots!.list.map((b) => { const q = book.get(b.id)!.find((x) => x.day === d)!; return `${RANKS[q.rank].name} ${q.res}`; }).join(', ')})`).join('; ')}`);
  const t1 = performance.now(), snap = snapshotOf(world), json = JSON.stringify(snap), took = performance.now() - t1;
  const sizes = (o: object) => { const m = new Map<string, number>(); for (const [k, v] of Object.entries(o)) bump(m, k, JSON.stringify(v)?.length ?? 0); return [...m].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${v.toLocaleString('en-GB')}`).join(', '); };
  say(`The save at day ${days}: ${json.length.toLocaleString('en-GB')} characters, ${Buffer.byteLength(json).toLocaleString('en-GB')} bytes, ${took.toFixed(0)} ms to write, ${world.citizens.size} citizens, ${world.chunks.size} chunks`);
  say(`  the biggest parts, characters: ${sizes(snap)}`);
  const people = snap.citizens as unknown as object[], each = new Map<string, number>();
  for (const c of people) for (const [k, v] of Object.entries(c)) bump(each, k, JSON.stringify(v)?.length ?? 0);
  say(`  a citizen, characters on average: ${[...each].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${Math.round(v / people.length)}`).join(', ')}`);
  say(`Gates: ${game.sim.gateways.totals.in} in, ${game.sim.gateways.totals.out} out, ${game.sim.gateways.unroutable} with no way home`);
}

// ---- which ---------------------------------------------------------------------------------------------------------

const [mode, ...args] = process.argv.slice(2);
if (mode === 'newcomer') {
  const [a, b] = (args[0] ?? '1-6').split('-').map(Number), scenes = args.slice(1).filter((k): k is Scene => k in SCENES), code = codeMark(), runs: NewcomerRun[] = [];
  for (let seed = a; seed <= (b ?? a); seed++) for (const scene of scenes.length ? scenes : (['solo', 'first', 'late'] as Scene[])) {
    const r = await newcomer(scene, seed, Number(process.env.MINS ?? 180), code);
    runs.push(r);
    if (OUT) appendFileSync(OUT, JSON.stringify(r) + '\n');
    console.error(`${scene} ${seed}: slot ${r.slot}, ${r.ups.join(' / ')}, ${r.residents} residents, low ${usd(r.low)}, ${r.seconds} s`);
  }
  newcomerTables(runs);
} else if (mode === 'table') {
  newcomerTables(args.flatMap((f) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as NewcomerRun)));
} else if (mode === 'bots') {
  const [n, max, days, seed] = args.map(Number);
  botTowns(n || 6, max || 8, days || 20, seed || 1, codeMark());
} else {
  say('usage: universe.ts newcomer <seeds> [solo first late aged] | bots <bots> <max> <days> [seed] | table <file>');
  process.exit(1);
}
process.exit(0);
