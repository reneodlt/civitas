/**
 * The universe (docs/multiplayer.md), driven over fake clients as mayors and as someone trying to spoil it for them:
 * the layout, a single frontier left as it was, charters handed out to people and bots, capacity (with and without
 * sign-in), who may buy and change what, the rate limit, the save round trip, the server's own mayors, and each town's
 * own demand. No network and no ports. About half a minute, most of it the bots' four game days.
 *
 *   npx tsx packages/server/src/universe-check.ts
 *
 * An assertion with a `BUG:` comment fails on purpose until the server is mended: do not soften it.
 */
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALL_TECH_IDS, FRONTIER_MONEY, KIND_ID, MOTORWAY_KIND, RANKS, RoadCls, STRIP_X0, STRIP_X1, Terrain, TICKS_PER_DAY, TOP_RANK, TRUNK_X, UNIVERSE_DEFAULT,
  UNIVERSE_MAX_MAYORS, Zone, capacityOf, charterRing, familyOf, isBuildable, isRingClassAux, isRoad, mulberry32, onStrip, packTile, rankNeeds, rowSlot, slotAt, slotHit,
  slotReserve, slotRow, slotSite, subFor, tileKey, townAt, townCount, universeRows,
  type ClientMsg, type ServerMsg, type Tool, type UniverseDef,
} from '@msimcity/shared';
import { World, emptyStats, type Player } from './world';
import { openCharter, seedCommons, seedFrontier } from './seed';
import { createGame } from './game';
import { snapshotOf, worldFromSnapshot, type Snapshot } from './snapshot';
import { devAuth } from './auth';
import { BotMayor, Bots, botId, botName } from './bots';
import { RATE_DEFAULT, type AuthHook, type GameConfig, type Net } from './net';
import type { Conn } from './transport';

let failed = 0, passed = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (cond) passed++; else failed++; };
const part = (s: string) => console.log(`\n-- ${s}`);
Math.random = mulberry32(1); // the same run each time

type Rect = { x: number; y: number; w: number; h: number };
type Welcome = Extract<ServerMsg, { t: 'welcome' }>;
const inRect = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const line = (x0: number, y0: number, x1: number, y1: number): [number, number][] => {
  const out: [number, number][] = [], n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)), sx = Math.sign(x1 - x0), sy = Math.sign(y1 - y0);
  for (let i = 0; i <= n; i++) out.push([x0 + sx * i, y0 + sy * i]);
  return out;
};
const slotOf = (w: World, id: string) => w.charterOf(id)?.k;

/** A game over fake connections. `join` says hello; `raw` sends an intent, `send` forgets what was said before it first. No rate limit unless `cfg` has one. */
function host(world: World, cfg: Partial<GameConfig> = {}, steps = 1) {
  let accept: ((c: Conn) => void) | null = null;
  const game = createGame(world, { onConnection: (fn) => { accept = fn; } }, { devTools: false, sandbox: false, ...cfg }, steps);
  const connect = () => {
    const got: ServerMsg[] = [], shut: number[] = [];
    let onMsg: ((d: string) => void) | null = null, onClose: (() => void) | null = null;
    accept!({ open: true, send: (d) => { got.push(JSON.parse(d)); }, close: (code) => { shut.push(code ?? 0); }, onMessage: (fn) => { onMsg = fn; }, onClose: (fn) => { onClose = fn; } });
    const raw = (m: ClientMsg | Record<string, unknown>) => onMsg!(JSON.stringify(m));
    const send = (m: ClientMsg | Record<string, unknown>) => { got.length = 0; raw(m); };
    const toasts = () => got.filter((m): m is Extract<ServerMsg, { t: 'toast' }> => m.t === 'toast').map((m) => m.msg);
    return { got, shut, raw, send, toasts, toast: () => toasts().at(-1) ?? '', close: () => onClose!(), welcome: undefined as Welcome | undefined, id: '' };
  };
  const join = (name: string) => {
    const c = connect();
    c.raw({ t: 'hello', name });
    c.welcome = c.got.find((m): m is Welcome => m.t === 'welcome'); c.id = c.welcome?.you ?? '';
    return c;
  };
  /** the same with a sign-in token: the answer comes after the token is checked */
  const signIn = async (name: string, token: string) => {
    const c = connect();
    c.raw({ t: 'hello', name, token });
    for (let i = 0; i < 100 && !c.got.some((m) => m.t === 'auth' || m.t === 'welcome'); i++) await new Promise((r) => setTimeout(r, 2));
    c.welcome = c.got.find((m): m is Welcome => m.t === 'welcome'); c.id = c.welcome?.you ?? '';
    return { ...c, auth: c.got.find((m): m is Extract<ServerMsg, { t: 'auth' }> => m.t === 'auth') };
  };
  return { game, world, net: game.net, connect, join, signIn };
}
const universe = (max: number, seed = 424242, pitch = UNIVERSE_DEFAULT.pitch) => { const w = new World(seed, { pitch, max }); seedFrontier(w); return w; };
const reload = (w: World) => worldFromSnapshot(JSON.parse(JSON.stringify(snapshotOf(w))) as Snapshot)!;
/** nothing but the rules in the way */
const rich = (p: Player) => { p.tech = [...ALL_TECH_IDS]; p.money = 1e9; };
/** every road tile joined to (x, y) by road */
function roadFrom(w: World, x: number, y: number): Set<string> {
  const seen = new Set<string>([tileKey(x, y)]), q: [number, number][] = [[x, y]];
  while (q.length) {
    const [cx, cy] = q.pop()!;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy, k = tileKey(nx, ny);
      if (seen.has(k) || !isRoad(w.getTile(nx, ny))) continue;
      seen.add(k); q.push([nx, ny]);
    }
  }
  return seen;
}
/** what is wrong with the opened charters: a missing or unbuilt gate, one off the strip, a road end not joined to slot 0's */
function siteFaults(w: World): string[] {
  const out: string[] = [], all = roadFrom(w, w.charters[0].home[0], w.charters[0].home[1]);
  for (const ch of w.charters) {
    const s = slotSite(ch.k, w.universe!), g = w.structureAt(s.gate[0], s.gate[1]);
    if (!g || g.kind !== MOTORWAY_KIND || g.doorX !== s.gate[0] || g.doorY !== s.gate[1] || (w.buildings.get(tileKey(...s.gate))?.level ?? 0) < 1) out.push(`slot ${ch.k}: no built gate`);
    else for (let x = g.ax; x < g.ax + g.w; x++) if (!onStrip(x)) { out.push(`slot ${ch.k}: gate off the strip`); break; }
    for (let x = s.gate[0] + 1; x <= s.home[0]; x++) if (!isRoad(w.getTile(x, s.home[1]))) { out.push(`slot ${ch.k}: road in broken at x ${x}`); break; }
    if (!all.has(tileKey(...ch.home))) out.push(`slot ${ch.k}: not joined to slot 0`);
  }
  return out;
}
/** make a mayor a City, by the real rank code: the needs met by hand (as loadtest/ranks.ts does), a measurement for each rank */
function toCity(w: World, net: Net, id: string) {
  const p = w.players.get(id)!, ch = w.charterOf(id)!, x = ch.x + 3, y = ch.y + 2;
  const stand = (dx: number, dy: number, zone: number, kind = zone, level = 1) => w.buildings.set(tileKey(x + dx, y + dy), { x: x + dx, y: y + dy, zone, id: kind, level, occupants: 0 });
  net.ranks!.state(p);
  for (let r = 1; r <= TOP_RANK; r++) for (const q of rankNeeds(r, true)) {
    if (q.id === 'residents') p.progress.housed = q.target;
    if (q.id === 'jobs') p.progress.jobs = q.target;
    if (q.id === 'shops') for (let i = 0; i < q.target; i++) stand(i, 0, Zone.Commercial);
    if (q.id === 'leisure') stand(0, 1, 10, KIND_ID['park']);
    if (q.id === 'cover') { stand(1, 1, Zone.Police, KIND_ID['police-box']); stand(2, 1, Zone.Fire, KIND_ID['fire-post']); }
    if (q.id === 'level2') for (let i = 0; i < q.target; i++) stand(i % 24, 2 + Math.floor(i / 24), Zone.Residential, Zone.Residential, 2);
    if (q.id === 'black') p.ranks!.black = q.target;
    if (q.id === 'school') p.progress.pupils = 5;
  }
  for (let i = 0; i < TOP_RANK + 1; i++) { w.tick++; net.ranks!.check(p); }
}

// ================================================================================================================
part('layout: slots, rows, reserves, the strip, towns');
{
  const bad: string[] = [];
  const defs: UniverseDef[] = [];
  for (const pitch of [104, 105, 112, 113, 512]) for (const max of [1, 2, 3, 4, 7, 16, 63, UNIVERSE_MAX_MAYORS]) defs.push({ pitch, max });
  for (const u of defs) {
    const tag = `pitch ${u.pitch} max ${u.max}`, [r0, r1] = universeRows(u), rows = Array.from({ length: u.max }, (_, k) => slotRow(k));
    if (new Set(rows).size !== u.max || Math.min(...rows) !== r0 + 0 || Math.max(...rows) !== r1) bad.push(`${tag}: rows ${r0}..${r1} are not the slots'`);
    if (rows.some((r, k) => rowSlot(r) !== k)) bad.push(`${tag}: rowSlot is not slotRow's inverse`);
    if (townCount(u) !== u.max) bad.push(`${tag}: ${townCount(u)} towns`);
    const res = rows.map((_, k) => slotReserve(k, u));
    for (let k = 0; k < u.max; k++) {
      const r = res[k], site = slotSite(k, u);
      if (r.x <= STRIP_X1 && r.x + r.w > STRIP_X0) bad.push(`${tag}: slot ${k}'s reserve is on the strip`);
      if (r.x !== STRIP_X1 + 1) bad.push(`${tag}: a gap between the strip and slot ${k}'s reserve`);
      if (!onStrip(site.gate[0]) || !onStrip(TRUNK_X)) bad.push(`${tag}: a gate or the regional road off the strip`);
      for (let j = k + 1; j < u.max; j++) if (overlap(r, res[j])) bad.push(`${tag}: slots ${k} and ${j} overlap`);
      // every corner of the reserve, inside and one tile out, and the row's middle
      for (const x of [r.x - 1, r.x, r.x + r.w - 1, r.x + r.w]) for (const y of [r.y - 1, r.y, site.home[1], r.y + r.h - 1, r.y + r.h]) {
        const want = res.findIndex((q) => inRect(q, x, y));
        if (slotAt(x, y, u) !== want && !(want === 0 && slotAt(x, y, u) === 0)) bad.push(`${tag}: slotAt(${x}, ${y}) is ${slotAt(x, y, u)}, not ${want}`);
        const hit = slotHit({ x, y, w: 1, h: 1 }, u);
        if (hit + 0 !== want) bad.push(`${tag}: slotHit at (${x}, ${y}) is ${hit}, not ${want}`);
        if (want >= 0 && slotHit({ x, y, w: 1, h: 1 }, u, want) !== -1) bad.push(`${tag}: slotHit does not leave out slot ${want} itself`);
      }
      if (townAt(site.home[1], u) !== slotRow(k) - r0) bad.push(`${tag}: slot ${k}'s road end is in town ${townAt(site.home[1], u)}`);
      for (const y of [r.y, r.y + r.h - 1]) if (townAt(y, u) !== townAt(site.home[1], u)) bad.push(`${tag}: slot ${k}'s reserve is in two towns`);
    }
  }
  ok(!bad.length, `${defs.length} layouts agree with themselves${bad.length ? `: ${bad.length} faults, first ${bad.slice(0, 3).join('; ')}` : ''}`);
  // every rectangle a purchase may be, against slotHit
  const u: UniverseDef = { pitch: 112, max: 5 }, rnd = mulberry32(3);
  let wrong = 0;
  for (let i = 0; i < 20000; i++) {
    const r = { x: Math.floor(rnd() * 160) - 60, y: Math.floor(rnd() * 800) - 400, w: 1 + Math.floor(rnd() * 48), h: 1 + Math.floor(rnd() * 48) }, mine = Math.floor(rnd() * 6) - 1;
    const hits = Array.from({ length: 5 }, (_, k) => k).filter((k) => k !== mine && overlap(r, slotReserve(k, u))), h = slotHit(r, u, mine);
    if (hits.length ? !hits.includes(h + 0) : h !== -1) wrong++;
  }
  ok(wrong === 0, '20,000 random rectangles: slotHit names a slot whose reserve is touched, or none');
  ok(townAt(56, u) === townAt(112, u) && townAt(55, u) === townAt(0, u) && townAt(-56, u) === townAt(0, u) && townAt(-57, u) === townAt(-112, u), 'halfway between rows a tile goes to one of the two towns beside it, in open country (row y 56 to the north one, -56 to the middle)');
  ok(townAt(1e6, u) === townCount(u) - 1 && townAt(-1e6, u) + 0 === 0, 'far beyond the last row it is still the last town, never an index off the end');
}

// ================================================================================================================
part('a world that is no universe is as it was');
{
  // sha256 of the tile, aux and sub layers over (-96..127)², from the commit before the feature (cd618f4)
  const GOLDEN: Record<number, [string, string]> = {
    1: ['745d4f6906b86f7b', 'c5c477db7193400b'], 7: ['678d31d6f25c0cbf', 'e36494e620d991e1'], 99: ['d68e81374b7231f4', '61fb31604749207d'], 424242: ['1bd05b1f3df26843', '9bef10671d796afc'],
  };
  const print = (w: World) => { const h = createHash('sha256'); for (let y = -96; y < 128; y++) for (let x = -96; x < 128; x++) h.update(`${w.getTile(x, y)},${w.auxAt(x, y)},${w.subAt(x, y)};`); return h.digest('hex').slice(0, 16); };
  const off: string[] = [];
  for (const [s, [frontier, commons]] of Object.entries(GOLDEN)) {
    const f = new World(Number(s)); seedFrontier(f); if (print(f) !== frontier) off.push(`frontier ${s}`);
    const c = new World(Number(s)); seedCommons(c, 0); if (print(c) !== commons) off.push(`Commons ${s}`);
  }
  ok(!off.length, `a single frontier and the Commons are tile for tile what they were before the feature, four seeds${off.length ? ` (${off.join(', ')} differ)` : ''}`);

  const w = universe(16), v = new World(424242); seedFrontier(v);
  const ch = w.charters[0];
  ok(ch.x === -20 && ch.y === -16 && ch.w === 32 && ch.h === 32 && ch.k === 0 && w.home![0] === -10 && w.home![1] === 0 && w.charter === ch, 'slot 0 of a universe: the charter at (-20, -16), the road end at (-10, 0)');
  let differ = 0;
  for (let x = -36; x <= -10; x++) for (let y = -2; y <= 2; y++) { const a = w.getTile(x, y), b = v.getTile(x, y); if ((a & ~3) !== (b & ~3) || w.auxAt(x, y) !== v.auxAt(x, y) || w.subAt(x, y) !== v.subAt(x, y)) differ++; }
  ok(differ === 0 && w.structureAt(-34, 0)?.kind === MOTORWAY_KIND, 'its road and gate are exactly a single frontier\'s, the gate\'s door at (-34, 0)');
}

// ================================================================================================================
part('every site, opened in any order');
{
  const faults: string[] = [];
  let dry = 1, warned = 0;
  const warn = console.warn; console.warn = () => { warned++; };
  for (let seed = 1; seed <= 12; seed++) {
    const w = universe(16, seed), order = Array.from({ length: 15 }, (_, i) => i + 1), rnd = mulberry32(seed);
    if (seed > 1) order.sort(() => rnd() - 0.5);
    for (const k of order) { openCharter(w, k); faults.push(...siteFaults(w).map((f) => `seed ${seed} ${f}`)); }
    for (const c of w.charters) { let n = 0; for (let y = c.y; y < c.y + c.h; y++) for (let x = c.x; x < c.x + c.w; x++) if (isBuildable(w.getTile(x, y))) n++; dry = Math.min(dry, n / 1024); }
    if (openCharter(w, 3) || openCharter(w, 16) || openCharter(w, -1) || openCharter(w, 1.5)) faults.push(`seed ${seed}: a slot opened twice or out of range`);
  }
  console.warn = warn;
  ok(!faults.length && !warned, `12 seeds, 16 slots each: every gate built, every road in whole, every pair of road ends joined after each opening${faults.length ? ` (${faults.length} faults: ${faults[0]})` : ''}`);
  ok(dry > 0.85, `the wettest of those 192 charters is ${Math.round(dry * 100)}% dry land`);
}

// ================================================================================================================
part('charters for people and bots');
{
  const h = host(universe(6)), names = ['Ada', 'Ben', 'Cy', 'Dot'];
  const cs = names.map((n) => h.join(n));
  ok(cs.every((c, i) => slotOf(h.world, c.id) === i), 'with no bots people take slots 0, 1, 2, 3');
  ok(cs.every((c, i) => JSON.stringify(c.welcome?.home) === JSON.stringify(slotSite(i, h.world.universe!).home)), 'welcome.home is each mayor\'s own road end');
  ok(cs.every((c) => c.welcome?.universe?.max === 6 && c.welcome.start === 'frontier'), 'and the welcome carries the layout');
  const owned = (id: string) => [...h.world.parcels.values()].filter((p) => p.owner === id);
  ok(cs.every((c, i) => { const p = owned(c.id), s = slotSite(i, h.world.universe!).charter; return p.length === 1 && p[0].x === s.x && p[0].y === s.y && p[0].w === 32 && p[0].h === 32; }), 'each has one 32×32 parcel, on their slot\'s site');
  let stray = 0; for (const p of h.world.parcels.values()) for (let y = p.y; y < p.y + p.h; y++) for (let x = p.x; x < p.x + p.w; x++) if (h.world.parcelIdAt(x, y) !== p.id) stray++;
  ok(stray === 0, 'and every tile of it carries its parcel');
  const again = h.join('ben'), before = h.world.parcels.size;
  ok(again.id === 'ben' && JSON.stringify(again.welcome?.home) === JSON.stringify(cs[1].welcome?.home) && h.world.parcels.size === before && h.world.charters.length === 4, 'a returning mayor keeps their charter and gets no second one');
  const e1 = h.connect(), e2 = h.connect();
  e1.raw({ t: 'hello', name: 'Eve' }); e2.raw({ t: 'hello', name: 'eve' });
  ok(owned('eve').length === 1 && h.world.charters.filter((c) => c.owner === 'eve').length === 1 && h.world.charters.length === 5, 'two hellos for one new name in the same tick make one mayor with one charter');
  ok(h.world.players.get('ada')!.money === FRONTIER_MONEY, 'a mayor starts with the frontier\'s money');
  ok(siteFaults(h.world).length === 0, 'the towns are joined by road');
}
{
  const h = host(universe(9), { bots: 5 }), bots = new Bots(h.game, 5);
  const ada = h.join('Ada'), ben = h.join('Ben'); // before the bots, who come after the server is listening
  ok(slotOf(h.world, ada.id) === 0 && slotOf(h.world, ben.id) === 3, 'with five bots people get slots 0 and 3, the kept ones left alone');
  ok(bots.start() === 5 && bots.list.map((b) => slotOf(h.world, b.id)).join() === '1,2,4,5,7', 'the bots take 1, 2, 4, 5 and 7');
  const c = h.join('Cy'), d = h.join('Dot'), e = h.join('Eve');
  ok(slotOf(h.world, c.id) === 6 && slotOf(h.world, d.id) === 8 && !e.welcome, 'then people get 6 and 8, and the fifth is refused');
  ok(siteFaults(h.world).length === 0, 'the towns are joined by road, though slot 3 was opened before slot 1');
  ok(h.net.connections === 5, `connections counts people only (${h.net.connections}, the refused one's socket among them)`);
}
{
  const w = universe(UNIVERSE_MAX_MAYORS), h = host(w);
  for (let i = 0; i < UNIVERSE_MAX_MAYORS; i++) h.join(`Mayor ${i}`);
  ok(w.charters.length === 64 && w.charters.every((c, k) => c.k === k && c.owner === `mayor-${k}`) && !siteFaults(w).length, 'a universe of 64 fills up, every town on the one road');
  ok(!h.join('One More').welcome && h.net.roster().free === 0, 'and takes no 65th');
  const one = host(universe(1)), a = one.join('Ada'), b = one.join('Ben');
  ok(slotOf(one.world, a.id) === 0 && !b.welcome && !one.world.players.has('ben') && one.net.roster().free === 0, 'a universe of one takes one');
}

// ================================================================================================================
part('capacity and names');
{
  const w = universe(4), h = host(w, { bots: 2 }), bots = new Bots(h.game, 2);
  bots.start();
  ok(h.net.roster().free === 2, 'four slots, two bots: two free');
  h.join('Ada'); h.join('Ben');
  const c = h.join('Cy');
  ok(!c.welcome && /has all the 4 mayors/.test(c.toast()) && !w.players.has('cy') && w.charters.length === 4, `the third person is refused ("${c.toast()}") and leaves no player record`);
  c.send({ t: 'build', tool: 'road', tiles: [[0, 0]] });
  ok(!c.got.length, 'and can send nothing');
  ok(!!h.join('Ada').welcome, 'a mayor already in it still gets in');
  const r = h.net.roster();
  ok(r.free === 0 && r.max === 4 && r.mayors.length === 4 && r.mayors.filter((m) => m.bot).length === 2, 'the roster: four mayors, two of them bots, none free');
}
{
  // one connection, one new mayor
  const w = universe(6), h = host(w); h.join('Ben');
  const c = h.join('Ada'), hello = (name: string) => { c.send({ t: 'hello', name }); return c.got.find((m): m is Welcome => m.t === 'welcome')?.you; };
  const count = () => [w.players.size, w.parcels.size, w.charters.filter((q) => q.owner).length].join();
  const was = count();
  ok(!hello('Cy') && /one town a mayor/.test(c.toast()) && count() === was && !w.players.has('cy'), `a connection that is a mayor cannot found a second town under a new name ("${c.toast()}")`);
  c.send({ t: 'parcel', id: w.parcelAt(-20, 112 * slotRow(1))!.id, name: 'Adaville' });
  ok(w.parcelAt(-20, 112)!.name === 'Adaville', 'and is still who it was');
  ok(hello('ada') === 'ada' && hello('Ben') === 'ben' && count() === was, 'a hello for a name that exists, its own or another, still goes through');
  ok(!hello('Cy') && !hello('Dot') && count() === was, 'but is no way round it: no new town after switching either');
  c.close();
  ok(!!h.join('Cy').welcome, 'somebody else can come in as that name');
  const o = new World(5); seedCommons(o, 0);
  const p = host(o).join('Ann'); p.send({ t: 'hello', name: 'Bob' });
  ok(o.players.has('bob') && p.got.some((m) => m.t === 'welcome'), 'in the Commons, where there are no charters to take, a new name goes through as before');
}
{
  const h = host(universe(4), { bots: 2 }), bots = new Bots(h.game, 2); bots.start();
  for (const n of ['Bot Hazel', 'bot-hazel', 'BOT_HAZEL']) ok(!h.join(n).welcome, `"${n}" is refused: it is a bot's player id`);
  ok(!h.join(botName(0)).welcome, `"${botName(0)}", the name the bot is listed under, cannot be taken by a person`);
  ok(new Set(h.net.roster().mayors.map((m) => m.name)).size === h.net.roster().mayors.length, 'no two mayors on the roster have one name');
}
{
  // more bots than slots: they take the lot
  const h = host(universe(4), { bots: 9 }), bots = new Bots(h.game, 9);
  ok(bots.start() === 4 && h.world.players.size === 4 && h.net.roster().free === 0 && !h.join('Ada').welcome && !siteFaults(h.world).length, 'nine bots in a universe of four: four seated, no records for the rest, no room for people');
}
{
  // a person called "Bot Hazel" from before the server had bots
  const w = universe(6), a = host(w).join('Bot Hazel');
  a.send({ t: 'parcel', id: w.parcelAt(-20, -16)!.id, name: 'My own town' });
  const w2 = reload(w), h2 = host(w2, { bots: 2 }), bots = new Bots(h2.game, 2);
  bots.start();
  // the bot's player id was a person's first: the bot sits out
  ok(!w2.players.get('bot-hazel')!.bot, 'a person named "Bot Hazel" is not turned into a bot when the server is started with bots');
  ok(!!h2.join('Bot Hazel').welcome, 'and can still come back to their town');
}
{
  // sign-in
  const dir = mkdtempSync(join(tmpdir(), 'civitas-universe-')), users = ['ana', 'ben', 'cat', 'dan', 'eve'];
  const token = (u: string) => { const body = Buffer.from(JSON.stringify({ sub: `dev:${u}`, exp: Date.now() + 1e6 })).toString('base64url'); return `${body}.${createHmac('sha256', Buffer.from('check')).update(body).digest('base64url')}`; };
  const provider = (file: string, claimExisting = false): AuthHook => devAuth({ users: users.map((u) => `${u}:x`).join(), secret: 'check', file: join(dir, file), claimExisting }).hook;
  const bound = (file: string) => (existsSync(join(dir, file)) ? JSON.parse(readFileSync(join(dir, file), 'utf8')).accounts : {}) as Record<string, { player: string }>;

  const w = universe(4), h = host(w, { bots: 2, auth: provider('a.json') }), bots = new Bots(h.game, 2);
  bots.start();
  const ana = await h.signIn('Ana', token('ana'));
  ok(ana.id === 'ana' && slotOf(w, 'ana') === 0, 'signed in, the first person gets slot 0');
  // two accounts after the last charter at once
  const [b, c] = await Promise.all([h.signIn('Ben', token('ben')), h.signIn('Cat', token('cat'))]);
  const winner = b.welcome ? b : c, loser = b.welcome ? c : b;
  ok(winner.welcome && !loser.welcome && loser.auth?.need === 'name' && /has all the 4 mayors/.test(loser.auth.msg ?? ''), `two sign in at once for the last charter: one gets it, the other is told ("${loser.auth?.msg}")`);
  ok(Object.keys(bound('a.json')).length === 2 && w.players.size === 4, 'and no account binding or player record is written for the one refused');
  const back = await h.signIn('whatever', token('ana'));
  ok(back.id === 'ana', 'a bound account comes back into a full world');

  const w2 = universe(6), h2 = host(w2, { bots: 2, auth: provider('b.json', true) }), bots2 = new Bots(h2.game, 2);
  bots2.start();
  const dan = await h2.signIn('Bot Hazel', token('dan'));
  ok(!dan.welcome && dan.auth?.need === 'name' && !bound('b.json')['dev:dan'], 'with claimExisting an account cannot claim a bot by its id, and nothing is bound');
  ok(!(await h2.signIn(botName(1), token('dan'))).welcome, `nor take the bot's name "${botName(1)}"`);

  // accounts.json outlives a world: the same accounts, a new universe that is full
  const w3 = universe(2), h3 = host(w3, { auth: provider('c.json') });
  await h3.signIn('Ana', token('ana')); await h3.signIn('Ben', token('ben'));
  const w4 = universe(1), h4 = host(w4, { auth: provider('c.json') });
  await h4.signIn('', token('ben'));
  const late = await h4.signIn('', token('ana'));
  // bound, but with no player record in this world: a newcomer, who needs a charter like any other
  ok(!late.welcome && !w4.players.has('ana'), `a bound account new to a full world is refused like anyone (it ${late.welcome ? `got in, with ${slotOf(w4, 'ana') === undefined ? 'no charter' : 'a charter'}` : 'was refused'})`);
}
{
  // an account bound to the mayor "Bot Hazel" in an earlier world, on a server that has since been given bots
  const file = join(mkdtempSync(join(tmpdir(), 'civitas-universe-')), 'd.json'), auth = devAuth({ users: 'ana:x', secret: 'check', file }).hook;
  const body = Buffer.from(JSON.stringify({ sub: 'dev:ana', exp: Date.now() + 1e6 })).toString('base64url'), token = `${body}.${createHmac('sha256', Buffer.from('check')).update(body).digest('base64url')}`;
  await host(universe(4), { auth }).signIn('Bot Hazel', token);
  const w = universe(4), h = host(w, { auth, bots: 1 }); new Bots(h.game, 1).start();
  const ana = await h.signIn('', token);
  // that player is the server's here, whatever the binding says
  ok(ana.id !== 'bot-hazel', 'an account bound to a bot\'s id in an earlier world does not get to play the bot');
}
{
  // a read-only showcase of a universe (SPECTATE=1 START=universe): looking takes nobody's place
  const w = universe(3), h = host(w, { spectate: true });
  let seen = 0;
  for (let i = 0; i < 5; i++) { const c = h.join(`Visitor ${i}`); if (c.welcome) seen++; c.close(); }
  // a visitor's player goes when they leave: nothing else of theirs may stay
  ok(seen === 5, `five people in turn can look round a read-only universe of three (${seen} could)`);
  ok(w.parcels.size === 0, `and leave no charters behind them (${w.parcels.size} left, owned by players who are gone)`);
}

// ================================================================================================================
part('land: who may buy what');
{
  const w = universe(4), u = w.universe!, h = host(w), ada = h.join('Ada'), ben = h.join('Ben');
  const A = w.players.get('ada')!; rich(A);
  const buy = (x: number, y: number, ww: number, hh: number) => { const n = w.parcels.size; ada.send({ t: 'buy', x, y, w: ww, h: hh }); return w.parcels.size > n; };
  ok(!buy(12, 0, 4, 4) && /charter is 32×32/.test(ada.toast()), 'a Camp cannot buy beyond its charter');
  toCity(w, h.net, 'ada'); rich(A);
  ok(A.ranks!.rank === TOP_RANK, 'Ada is a City now, Ben still a Camp');
  const holds = (id: string, k: number) => { const r = slotReserve(k, u); for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) if (w.parcelAt(x, y)?.owner !== id) return false; return true; };
  const outside = (id: string, k: number) => [...w.parcels.values()].filter((p) => p.owner === id && !(p.x >= slotReserve(k, u).x && p.y >= slotReserve(k, u).y && p.x + p.w <= slotReserve(k, u).x + 96 && p.y + p.h <= slotReserve(k, u).y + 96)).length;
  ok(holds('ada', 0) && outside('ada', 0) === 0, 'each rank\'s ring was granted: she holds all of her reserve and not a tile outside it');
  // Ada's reserve is x -30..65, y -48..47; slot 2 (not taken) is y -160..-65, slot 1 (Ben's) y 64..159
  for (const [k, y, edge, d] of [[1, 48, 63, 1], [2, -49, -64, -1]] as const) {
    const who = k === 1 ? 'Ben\'s' : 'an untaken';
    ok(!buy(0, d > 0 ? y : edge - 1, 3, 17) && /held for/.test(ada.toast()), `a purchase reaching one tile into ${who} reserve is refused ("${ada.toast().slice(0, 60)}...")`);
    ok(buy(0, d > 0 ? y : edge, 3, 16), 'one tile shorter, up to its edge, is sold');
    ok(!buy(20, d > 0 ? edge + 1 : edge - 4, 4, 4) && /held for/.test(ada.toast()), 'and land just past that edge is not');
  }
  ok(buy(66, 0, 4, 4), 'open country east of the reserve is sold');
  let sold = 0; for (const [x, y, ww, hh] of [[-31, 0, 1, 5], [-38, 20, 8, 4], [-31, -48, 1, 1], [-38, 47, 1, 1], [-45, 10, 8, 3]] as const) if (buy(x, y, ww, hh) || !/regional road/.test(ada.toast())) sold++;
  ok(sold === 0, 'nothing on the strip is sold, nor a rectangle that only touches its first or last column');
  toCity(w, h.net, 'ben');
  ok(holds('ben', 1) && outside('ben', 1) === 0, 'and so does Ben, a City after her, though she has bought up to its edge');
  let wrong = 0;
  for (const mine of ['ada', 'ben']) for (let y = -170; y < 290; y++) for (const x of [-40, -39, -38, -37, -32, -31, -30, 0, 64, 65, 66, 67]) {
    const s = slotAt(x, y, u), want = onStrip(x) || (s >= 0 && s + 0 !== slotOf(w, mine));
    if (!!h.net.ranks!.landRefusal(w.players.get(mine)!, { x, y, w: 1, h: 1 }) !== want) wrong++;
  }
  ok(wrong === 0, 'landRefusal agrees tile by tile with the strip and the reserves, for two Cities');
}
{
  // splitting the charter, corner parcel and all
  const w = universe(3), h = host(w), ada = h.join('Ada'); h.join('Ben');
  const ch = w.charterOf('ada')!;
  ada.send({ t: 'parcelOp', op: 'split', id: w.parcelAt(ch.x, ch.y)!.id, axis: 'x', at: ch.x + 4 });
  ada.send({ t: 'parcelOp', op: 'split', id: w.parcelAt(ch.x, ch.y)!.id, axis: 'y', at: ch.y + 4 });
  ok(slotOf(w, 'ada') === 0 && w.parcelAt(ch.x, ch.y)!.w === 4, 'a mayor whose corner parcel is a 4×4 split off is still the charter\'s holder');
  toCity(w, h.net, 'ada');
  let mine = 0; const r = slotReserve(0, w.universe!); for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) if (w.parcelAt(x, y)?.owner === 'ada') mine++;
  ok(mine === 96 * 96, 'and their charter still grows to its full ring');
}
{
  // the recovery plan's "sell empty land" (sim/finance.ts sellLand) on a charter with nothing built on it
  const w = universe(3), h = host(w), ada = h.join('Ada'), ch = w.charterOf('ada')!;
  ada.send({ t: 'build', tool: 'bulldoze', tiles: line(ch.x, 0, -10, 0) }); // the lane counts as something built
  ada.send({ t: 'recover', action: 'sell' });
  ok(w.parcelIdAt(ch.x, ch.y) === 0 && slotOf(w, 'ada') === 0, 'a mayor who sells the whole empty charter back keeps the slot');
  const ben = h.join('Ben');
  ok(slotOf(w, ben.id) === 1, 'which is not given to the next to join');
  ada.send({ t: 'buy', x: ch.x, y: ch.y, w: 32, h: 32 });
  // below City only the ring reached so far is for sale to its holder, but that much is
  ok(w.parcelAt(ch.x, ch.y)?.owner === 'ada', `and can buy land inside their own charter again ("${ada.toast().slice(0, 70)}...")`);
}

// ================================================================================================================
part('protection: an attacker with every technology and no lack of money');
{
  const u: UniverseDef = { pitch: 112, max: 4 };
  const fresh = () => {
    const w = new World(424242, u); seedFrontier(w);
    const h = host(w), ada = h.join('Ada'), ben = h.join('Ben');
    rich(w.players.get('ada')!); rich(w.players.get('ben')!);
    return { w, h, ada, ben };
  };
  /** nobody but Ben may change these for Ada: the strip, Ben's reserve (his parcel in it) and the untaken slot 2's */
  const guarded = (x: number, y: number) => onStrip(x) || slotAt(x, y, u) > 0;
  type Setup = ReturnType<typeof fresh>;
  /** send one intent and say what it changed on guarded land */
  const strike = (s: Setup, m: Record<string, unknown>): string | null => {
    const { w } = s, rules = () => JSON.stringify(w.roadRulesList().filter(([x, y]) => guarded(x, y))), was = rules();
    for (const d of [w.dirtyTiles, w.dirtyAux, w.dirtySub, w.dirtyUnder]) d.clear();
    w.players.get('ada')!.money = 1e9;
    s.ada.send(m);
    for (const d of [w.dirtyTiles, w.dirtyAux, w.dirtySub, w.dirtyUnder]) for (const [x, y] of d.values()) if (guarded(x, y)) return `changed (${x}, ${y})`;
    if (rules() !== was) return 'changed a road rule';
    if (s.h.game.utilities.links.some((l) => { for (let i = 0; i < l.tiles.length; i += 2) if (guarded(l.tiles[i], l.tiles[i + 1])) return true; return false; })) return 'ran a trunk line';
    return null;
  };
  const where: Record<string, [number, number][]> = {
    'the regional road': line(TRUNK_X, 40, TRUNK_X, 50), 'a crossing of it': [[TRUNK_X, 112]], 'its crossing by the attacker\'s own road in': [[TRUNK_X, 0]], 'the road before a crossing': [[-32, 112]],
    'the attacker\'s own road in, on the strip': line(-33, 0, -32, 0), 'a gate': [[-34, 112], [-35, 112], [-36, 113]], 'the attacker\'s own gate': [[-34, 0]], 'bare strip': line(-38, 20, -36, 20), 'across the strip': line(-29, 30, -40, 30),
    'Ben\'s road in': line(-29, 112, -22, 112), 'beside Ben\'s road in': line(-29, 111, -22, 111), 'across Ben\'s road in': line(-25, 116, -25, 108), 'Ben\'s charter\'s road': line(-19, 112, -12, 112), 'Ben\'s charter': line(0, 100, 6, 100),
    'Ben\'s reserve': line(30, 100, 36, 100), 'the edge of Ben\'s reserve': [[65, 159], [65, 64], [-30, 64]], 'into Ben\'s reserve from open country': line(40, 60, 40, 70), 'the untaken reserve': line(0, -112, 6, -112), 'its edge': [[-30, -65], [65, -160]],
    'into the untaken one from open country': line(10, -60, 10, -70),
  };
  const tools: Tool[] = ['bulldoze', 'road', 'res', 'com', 'ind', 'off', 'park', 'busstop', 'police', 'handyman', 'substation', 'library', 'camp', 'motorway', 'airport', 'railstation', 'gasplant', 'lakepark', 'metroentrance', 'kerbbays',
    'roundabout', 'flyover', 'miniroundabout', 'interchange', 'turnrule', 'pelican', 'rail', 'runway', 'pylons', 'cable'];
  const broke: string[] = [], roadBroke: string[] = [];
  let s = fresh(), n = 0, roads = 0;
  const attempt = (m: Record<string, unknown>, what: string) => { const road = m.tool === 'road'; if (road) roads++; else n++; const r = strike(s, m); if (r) { (road ? roadBroke : broke).push(`${what}: ${r}`); s = fresh(); } };
  for (const dev of [false, true]) for (const [place, tiles] of Object.entries(where)) {
    for (const tool of tools) attempt({ t: 'build', tool, tiles, ...(dev ? { dev } : {}) }, `${tool}${dev ? ' (dev)' : ''} on ${place}`);
    attempt({ t: 'build', tool: 'road', tiles, demolish: true, dev }, `road, demolishing, on ${place}`);
    attempt({ t: 'build', tool: 'bulldoze', under: true, tiles, dev }, `underground bulldozer on ${place}`);
    for (const rule of ['hgv', 'bus', 'yellow', 'zone20']) for (const on of [true, false]) attempt({ t: 'streetRule', rule, tiles, on, dev }, `street rule ${rule} on ${place}`);
    attempt({ t: 'gatewayLimit', x: tiles[0][0], y: tiles[0][1], on: true }, `visitor limit on ${place}`);
    attempt({ t: 'undoRoad' }, `undo after ${place}`);
  }
  const list = (b: string[]) => (b.length ? ` (${b.length} did: ${b.slice(0, 3).join('; ')})` : '');
  ok(!broke.length, `${n} strikes with ${tools.length - 1} tools, street rules and gateway limits, with and without the dev flag, change nothing on the strip or in two reserves${list(broke)}`);
  // a change of class is no new road: planRoad does not ask env.land about it, Net.road has to.
  // The strip and the roads in are country lanes, so the plain road tool, its class the default street, is enough.
  ok(!roadBroke.length, `nor do ${roads} with the road tool${list(roadBroke)}`);
  for (const [place, tiles] of [['the regional road', where['the regional road']], ['Ben\'s road in', where['Ben\'s road in']], ['the road in Ben\'s own charter', where['Ben\'s charter\'s road']]] as const) {
    const r = strike(fresh(), { t: 'build', tool: 'road', cls: RoadCls.OneWay, tiles });
    ok(!r, `${place} cannot be made a one-way street by another mayor${r ? ` (it ${r})` : ''}`);
  }
  {
    const { w, ada } = fresh(), A = w.players.get('ada')!;
    A.money = 1000;
    ada.send({ t: 'build', tool: 'road', tiles: where['the regional road'] }); ada.send({ t: 'build', tool: 'road', tiles: where['Ben\'s charter\'s road'] });
    // the plan's cost counts the barred tiles: they must not be paid for
    ok(A.money === 1000, `and a refused change of class costs nothing ($${1000 - A.money} was taken)`);
    A.money = 1000;
    ada.send({ t: 'build', tool: 'road', tiles: line(-30, 0, -21, 0) });
    ok(w.auxAt(-25, 0) === 0 && A.money < 1000, 'while the road in in her own reserve is hers to remake, for money');
  }
  {
    // crossroads to put the junction tools on: the regional road's own, Ada's one and two tiles off the strip and at the edge of Ben's reserve, Ben's in his
    const scene = () => {
      const z = fresh(); z.h.join('Cy');
      for (const x of [-29, -26]) z.ada.send({ t: 'build', tool: 'road', tiles: line(x, -6, x, 6) });
      z.ada.send({ t: 'build', tool: 'road', tiles: line(40, 54, 40, 63) }); z.ada.send({ t: 'build', tool: 'road', tiles: line(34, 63, 46, 63) });
      z.ben.send({ t: 'build', tool: 'road', tiles: line(-25, 106, -25, 118) }); z.ben.send({ t: 'build', tool: 'road', tiles: line(0, 106, 0, 118) }); z.ben.send({ t: 'build', tool: 'road', tiles: line(-6, 112, 6, 112) });
      // no junction goes on a country lane: made plain street here, or the tools would stop at that and never come to whose land it is
      for (const y0 of [-112, 0, 112]) for (const [x, y] of [...line(-33, y0, -10, y0), ...line(TRUNK_X, y0 - 6, TRUNK_X, y0 + 6)]) if (isRoad(z.w.getTile(x, y))) z.w.setRoadClass(x, y, 0);
      return z;
    };
    let z = scene(), tried = 0;
    ok([[-31, 1], [-31, -1], [-29, 1], [40, 62], [39, 63], [-25, 111], [0, 113]].every(([x, y]) => isRoad(z.w.getTile(x, y))), 'the crossroads for the junction tools are laid');
    const bad: string[] = [], spots: [number, number][] = [...line(-33, 0, -26, 0), ...line(-31, -2, -31, 2), ...line(38, 63, 42, 63), [40, 62], ...line(-27, 112, -23, 112), ...line(-2, 112, 2, 112), [-25, 111], [0, 111], [-31, 112], [-32, 112]];
    for (const tool of ['roundabout', 'miniroundabout', 'flyover', 'interchange', 'pelican'] as Tool[]) for (const at of spots) { tried++; const r = strike(z, { t: 'build', tool, tiles: [at] }); if (r) { bad.push(`${tool} at (${at}): ${r}`); z = scene(); } }
    ok(!bad.length, `${tried} goes with the junction tools on and beside them change nothing that is held${list(bad)}`);
    z = scene();
    z.ada.send({ t: 'build', tool: 'roundabout', tiles: [[-26, 0]] });
    ok(isRoad(z.w.getTile(-25, 1)), 'though Ada can build a roundabout on the road in her own reserve, clear of the strip');
    z.ben.send({ t: 'build', tool: 'roundabout', tiles: [[-25, 112]] });
    ok(isRoad(z.w.getTile(-24, 111)), 'and Ben on his');
    ok([[-24, 111], [-26, 112], [-25, 112]].every((at) => !strike(z, { t: 'build', tool: 'bulldoze', tiles: [at] })), 'which she cannot take out');
  }
  {
    // the arm clicked, (-30, 0), is in the attacker's own reserve; the junction the sign goes on, (-31, 0), is on the strip
    const r = strike(fresh(), { t: 'build', tool: 'turnrule', tiles: [[-30, 0]] });
    ok(!r, `a mayor cannot put a sign on the regional road's junction from their own road in${r ? ` (it ${r})` : ''}`);
  }
  {
    // land at the corner of Ben's reserve, which is y 64 and up, x 65 and down
    const z = fresh(), { w, h, ada } = z;
    toCity(w, h.net, 'ada'); rich(w.players.get('ada')!);
    ada.send({ t: 'buy', x: 50, y: 48, w: 16, h: 16 }); ada.send({ t: 'buy', x: 66, y: 48, w: 10, h: 30 });
    const sub = KIND_ID['substation'], node = (x: number, y: number) => w.setTile(x, y, packTile(Terrain.Grass, false, familyOf(sub), 1), subFor(sub));
    node(60, 60); node(70, 70);
    ok(w.parcelAt(60, 60)?.owner === 'ada' && w.parcelAt(70, 70)?.owner === 'ada', 'a City owns land in open country either side of the corner of Ben\'s reserve');
    const full: [number, number][] = [...line(70, 70, 60, 70), ...line(60, 69, 60, 60)];
    ok(!strike(z, { t: 'build', tool: 'pylons', tiles: full }) && /held for/.test(ada.toast()), 'pylons dragged across that corner are refused');
    // Utilities.lay() works the path out from the first and last tile (trackDragPath), whatever was sent between them
    const r = strike(z, { t: 'build', tool: 'pylons', tiles: [[70, 70], [60, 60]] });
    ok(!r, `and still are when only the two ends are sent${r ? ` (it ${r} over held land)` : ''}`);
  }
  {
    // land that touches a road gives no say where the road is kept: Ada's reserve borders the strip, and she buys up to the edge of Ben's
    const z = fresh(), { w, h, ada, ben } = z;
    toCity(w, h.net, 'ada'); rich(w.players.get('ada')!);
    ada.send({ t: 'buy', x: 0, y: 48, w: 16, h: 16 });
    ben.send({ t: 'build', tool: 'road', tiles: line(0, 64, 12, 64) });
    ok(w.parcelAt(-30, 5)?.owner === 'ada' && w.parcelAt(5, 63)?.owner === 'ada' && isRoad(w.getTile(5, 64)), 'Ada\'s own land touches the regional road, and a road Ben has laid on the edge of his reserve');
    const got = ([[TRUNK_X, 5], [5, 64]] as [number, number][]).flatMap((t) => [strike(z, { t: 'build', tool: 'bulldoze', tiles: [t] }), strike(z, { t: 'build', tool: 'road', cls: RoadCls.OneWay, tiles: [t, [t[0], t[1] + 1]] })]);
    ok(got.every((g) => !g), 'which does not let her take up or remake either');
    ben.send({ t: 'build', tool: 'bulldoze', tiles: [[5, 64]] });
    // BUG: held() refuses a road that touches only somebody else's parcel, even in the asker's own reserve: a neighbour who buys beside it locks it for both
    ok(!isRoad(w.getTile(5, 64)), `and Ben can still take up his own road in his own reserve ("${ben.toast()}")`);
  }
  {
    // Ben's bridge runs from his reserve out into open country (x 66 on): water painted from x 63 to 68
    const z = fresh(), { w, ben } = z;
    for (let y = 108; y <= 116; y++) for (let x = 60; x <= 71; x++) w.setTile(x, y, packTile(x >= 63 && x <= 68 ? Terrain.Water : Terrain.Grass, false, 0, 0));
    ben.send({ t: 'build', tool: 'road', tiles: line(60, 112, 71, 112) });
    ok(isRoad(w.getTile(64, 112)) && isRoad(w.getTile(67, 112)), 'Ben, with Civil engineering, bridges the water at the edge of his reserve');
    ok(!strike(z, { t: 'build', tool: 'bulldoze', tiles: [[64, 112]] }) && isRoad(w.getTile(64, 112)), 'the end of it in his reserve cannot be taken up');
    // any deck tile takes up the whole span
    const r = strike(z, { t: 'build', tool: 'bulldoze', tiles: [[67, 112]] });
    ok(!r, `nor can it be by bulldozing the end outside it${r ? ' (the whole bridge went)' : ''}`);
  }
}
{
  // what a mayor may do on their own held land, and what Public works still guards
  const w = universe(3), h = host(w), ada = h.join('Ada'), A = w.players.get('ada')!;
  h.join('Ben'); A.money = 1e6;
  ada.send({ t: 'build', tool: 'road', tiles: line(-10, 0, 20, 0) });
  ok(isRoad(w.getTile(11, 0)) && !isRoad(w.getTile(12, 0)) && /Public works/.test(ada.toast()), `a road out of the charter stops at its edge without Public works ("${ada.toast()}")`);
  ada.send({ t: 'build', tool: 'road', tiles: line(12, 0, 20, 0), dev: true });
  ok(!isRoad(w.getTile(12, 0)), 'and the dev flag does not help on this server');
  A.tech = [...ALL_TECH_IDS];
  ada.send({ t: 'build', tool: 'road', tiles: line(12, 0, 70, 0) });
  ok(isRoad(w.getTile(65, 0)) && isRoad(w.getTile(70, 0)), 'with it the road runs through their reserve and on into open country');
  ada.send({ t: 'build', tool: 'bulldoze', tiles: line(12, 0, 70, 0) });
  ok(!isRoad(w.getTile(12, 0)) && !isRoad(w.getTile(70, 0)), 'and they can take it up');
  ada.send({ t: 'build', tool: 'bulldoze', tiles: line(-30, 0, -21, 0) });
  ok(!isRoad(w.getTile(-30, 0)) && !isRoad(w.getTile(-21, 0)) && isRoad(w.getTile(-31, 0)), 'their own road in is theirs, up to the strip');
  ada.send({ t: 'build', tool: 'res', tiles: [[30, 0]] });
  ok(w.kindIdAt(30, 0) === 0 && /Buy this land/.test(ada.toast()), 'unclaimed land in the reserve is not zoned before it is granted');
}
{
  // anywhere, the Commons too: a public road beside somebody's land
  const w = new World(5); seedCommons(w, 0);
  const h = host(w), ann = h.join('Ann'), bob = h.join('Bob');
  rich(w.players.get('ann')!); rich(w.players.get('bob')!);
  for (let y = 190; y < 240; y++) for (let x = 190; x < 240; x++) w.setTile(x, y, packTile(x >= 210 && x <= 213 && y < 212 ? Terrain.Water : Terrain.Grass, false, 0, 0));
  bob.send({ t: 'buy', x: 214, y: 195, w: 10, h: 10 });
  bob.send({ t: 'build', tool: 'road', tiles: line(204, 200, 216, 200) });
  ok(w.parcelAt(214, 200)?.owner === 'bob' && isRoad(w.getTile(213, 200)), 'Bob has land with a public bridge to it');
  bob.send({ t: 'build', tool: 'road', tiles: line(219, 205, 219, 212) });
  const dig = (c: typeof ann, x: number, y: number) => { c.send({ t: 'build', tool: 'bulldoze', tiles: [[x, y]] }); return !isRoad(w.getTile(x, y)); };
  ok(!dig(ann, 219, 205) && /serves Bob/.test(ann.toast()), `Ann cannot take up the public road at his boundary ("${ann.toast()}")`);
  ok(!dig(ann, 213, 200), 'nor the deck tile of the bridge there');
  ok(dig(ann, 219, 212), 'she can take up public road that touches nobody\'s land');
  ok(dig(bob, 219, 205), 'and Bob can take up what serves his own land');
  dig(ann, 210, 200);
  // the same here: Bob's land would be cut off
  ok(isRoad(w.getTile(213, 200)), 'bulldozing the far end of the bridge does not take the tile at Bob\'s boundary with it');
  // a roundabout: centre (225, 200), its west side one tile off Bob's land (x 214..223)
  bob.send({ t: 'build', tool: 'road', tiles: line(222, 200, 230, 200) }); bob.send({ t: 'build', tool: 'road', tiles: line(225, 196, 225, 204) });
  bob.send({ t: 'build', tool: 'roundabout', tiles: [[225, 200]] });
  ok(isRoad(w.getTile(224, 199)) && isRoad(w.getTile(226, 199)), 'Bob builds a roundabout on the public road at his boundary');
  ok(!dig(ann, 224, 199), 'Ann cannot take it out from his side');
  dig(ann, 226, 199);
  ok(isRoad(w.getTile(224, 199)), 'nor from the far side');
  // a mayor's first land may be anywhere, their next must border it: a new neighbour for each place
  const cat = h.join('Cat'), dan = h.join('Dan');
  for (const id of ['cat', 'dan']) rich(w.players.get(id)!);
  // two bridges on one line, seven tiles apart: Ann's on her land (x 204..213, y 220..), Cat's on theirs (x 214..223)
  for (let y = 215; y < 240; y++) for (let x = 200; x < 230; x++) w.setTile(x, y, packTile(y < 232 && [210, 211, 218, 219].includes(x) ? Terrain.Water : Terrain.Grass, false, 0, 0));
  ann.send({ t: 'buy', x: 204, y: 220, w: 10, h: 10 }); cat.send({ t: 'buy', x: 214, y: 220, w: 10, h: 10 });
  ann.send({ t: 'build', tool: 'road', tiles: line(206, 222, 213, 222) }); cat.send({ t: 'build', tool: 'road', tiles: line(215, 222, 222, 222) });
  ok(isRoad(w.getTile(210, 222)) && isRoad(w.getTile(218, 222)) && !dig(ann, 218, 222), 'Ann and Cat each have a bridge on their own land, and Ann cannot take up the other');
  // only the span clicked counts, not another bridge on the same line
  ok(dig(ann, 210, 222), `she can take up her own though another is near ("${ann.toast()}")`);
  // two mini-roundabouts two tiles apart, one each side of the boundary
  ann.send({ t: 'build', tool: 'road', tiles: line(212, 225, 213, 225) }); ann.send({ t: 'build', tool: 'road', tiles: line(212, 223, 212, 227) });
  cat.send({ t: 'build', tool: 'road', tiles: line(214, 225, 216, 225) }); cat.send({ t: 'build', tool: 'road', tiles: line(214, 223, 214, 227) });
  ann.send({ t: 'build', tool: 'miniroundabout', tiles: [[212, 225]] }); cat.send({ t: 'build', tool: 'miniroundabout', tiles: [[214, 225]] });
  ok(w.auxAt(212, 225) !== 0 && w.auxAt(214, 225) !== 0, 'and a mini-roundabout each, two tiles apart');
  ann.send({ t: 'build', tool: 'bulldoze', tiles: [[212, 225]] });
  // and only the junction clicked
  ok(w.auxAt(212, 225) === 0, `she can take hers out ("${ann.toast()}")`);
  // the big roundabout is five wide: one far corner beside Dan's land, the click on the other
  for (let y = 245; y < 275; y++) for (let x = 200; x < 230; x++) w.setTile(x, y, packTile(Terrain.Grass, false, 0, 0));
  ann.send({ t: 'build', tool: 'road', cls: RoadCls.Avenue, tiles: line(203, 260, 217, 260) }); ann.send({ t: 'build', tool: 'road', cls: RoadCls.Avenue, tiles: line(210, 252, 210, 268) });
  ann.send({ t: 'build', tool: 'roundabout', tiles: [[210, 260]] });
  const ring: [number, number][] = []; for (let y = 250; y < 272; y++) for (let x = 202; x < 220; x++) if (isRingClassAux(w.auxAt(x, y))) ring.push([x, y]);
  const x1 = Math.max(...ring.map((q) => q[0])), y0 = Math.min(...ring.map((q) => q[1])), y1 = Math.max(...ring.map((q) => q[1])), x0 = Math.min(...ring.map((q) => q[0]));
  dan.send({ t: 'buy', x: x1 + 1, y: y0 - 3, w: 4, h: 4 });
  ok(ring.length === 16 && w.parcelAt(x1 + 1, y0)?.owner === 'dan', 'a big roundabout on public road, one corner at land Dan has bought');
  const at = (x: number, y: number) => { ann.send({ t: 'build', tool: 'bulldoze', tiles: [[x, y]] }); return isRingClassAux(w.auxAt(x1, y0)); };
  ok(at(x1, y0), 'Ann cannot take it out from that corner');
  // five across: the far side counts too
  ok(at(x0, y1), 'nor from the opposite one');
  // a public road between two owners: either's, and nobody else's
  for (let y = 200; y < 220; y++) for (let x = 245; x < 275; x++) w.setTile(x, y, packTile(Terrain.Grass, false, 0, 0));
  const eli = h.join('Eli'), fay = h.join('Fay');
  for (const id of ['eli', 'fay']) rich(w.players.get(id)!);
  eli.send({ t: 'buy', x: 250, y: 205, w: 8, h: 8 }); fay.send({ t: 'buy', x: 259, y: 205, w: 8, h: 8 });
  eli.send({ t: 'build', tool: 'road', tiles: line(258, 202, 258, 214) });
  ok(w.parcelAt(257, 208)?.owner === 'eli' && w.parcelAt(259, 208)?.owner === 'fay' && !w.parcelAt(258, 208) && isRoad(w.getTile(258, 208)), 'a public road runs between Eli\'s land and Fay\'s');
  const oneWay = (c: typeof ann, y0: number, y1: number) => { const was = w.auxAt(258, y0); c.send({ t: 'build', tool: 'road', cls: RoadCls.OneWay, tiles: line(258, y0, 258, y1) }); return w.auxAt(258, y0) !== was; };
  ok(!oneWay(ann, 206, 208) && !dig(ann, 258, 208), `Ann, whose land is elsewhere, can neither change its class nor take it up ("${ann.toast()}")`);
  ok(oneWay(eli, 206, 207) && oneWay(fay, 210, 211), 'Eli and Fay can each change its class');
  ok(dig(eli, 258, 206) && dig(fay, 258, 211) && dig(fay, 258, 207) && dig(eli, 258, 210), 'and each take it up, the part the other laid or changed too');
  // a public bridge from Gil's bank to Hal's: x 250..257 is Gil's, 258..261 water, 262..269 Hal's
  for (let y = 225; y < 245; y++) for (let x = 245; x < 275; x++) w.setTile(x, y, packTile(x >= 258 && x <= 261 ? Terrain.Water : Terrain.Grass, false, 0, 0));
  const gil = h.join('Gil'), hal = h.join('Hal');
  for (const id of ['gil', 'hal']) rich(w.players.get(id)!);
  gil.send({ t: 'buy', x: 250, y: 230, w: 8, h: 8 }); hal.send({ t: 'buy', x: 262, y: 230, w: 8, h: 8 });
  hal.send({ t: 'build', tool: 'road', tiles: line(262, 233, 266, 233) }); gil.send({ t: 'build', tool: 'road', tiles: line(253, 233, 262, 233) });
  ok(isRoad(w.getTile(259, 233)) && w.parcelAt(257, 233)?.owner === 'gil' && w.parcelAt(262, 233)?.owner === 'hal' && !dig(ann, 259, 233), 'a public bridge runs from Gil\'s land to Hal\'s, and Ann cannot take it up');
  // BUG: takeUp() is asked tile by tile, so each owner is refused for the end that touches only the other's land: nobody can ever remove it
  ok(dig(gil, 259, 233) || dig(hal, 259, 233), `but one of the two whose land it touches can ("${hal.toast()}")`);
  // two mini-roundabouts on neighbouring tiles, one each side of a boundary
  for (let y = 250; y < 270; y++) for (let x = 245; x < 275; x++) w.setTile(x, y, packTile(Terrain.Grass, false, 0, 0));
  const ida = h.join('Ida'), jon = h.join('Jon');
  for (const id of ['ida', 'jon']) rich(w.players.get(id)!);
  ida.send({ t: 'buy', x: 250, y: 253, w: 8, h: 10 }); jon.send({ t: 'buy', x: 258, y: 253, w: 8, h: 10 });
  for (const [c, x0, x1, x] of [[ida, 253, 257, 257], [jon, 258, 262, 258]] as const) { c.send({ t: 'build', tool: 'road', tiles: line(x0, 258, x1, 258) }); c.send({ t: 'build', tool: 'road', tiles: line(x, 255, x, 261) }); }
  ida.send({ t: 'build', tool: 'miniroundabout', tiles: [[257, 258]] }); jon.send({ t: 'build', tool: 'miniroundabout', tiles: [[258, 258]] });
  ok(w.auxAt(257, 258) !== 0 && w.auxAt(258, 258) !== 0, 'Ida and Jon have a mini-roundabout each, on tiles that touch');
  ida.send({ t: 'build', tool: 'bulldoze', tiles: [[257, 258]] });
  // BUG: junctionTiles() follows any junction tiles that touch, so two separate junctions side by side count as one
  ok(w.auxAt(257, 258) === 0, `and Ida can take their own out ("${ida.toast()}")`);
  // the land rules are not a universe's here
  ok(!h.net.ranks!.landRefusal(w.players.get('ann')!, { x: -34, y: 100, w: 4, h: 4 }), 'beside the Commons no strip or reserve is kept');
}

// ================================================================================================================
part('the rate limit');
{
  const w = universe(4), h = host(w, { bots: 1, rate: RATE_DEFAULT }), bots = new Bots(h.game, 1); bots.start();
  const real = Date.now; let now = real();
  Date.now = () => now;
  const ada = h.join('Ada'), ben = h.join('Ben'), pid = w.parcelAt(-20, -16)!.id;
  let applied = 0;
  const burst = (n: number) => { applied = 0; ada.got.length = 0; for (let i = 0; i < n; i++) { const name = `t${i}-${now}`.slice(-24); ada.raw({ t: 'parcel', id: pid, name }); if (w.parcels.get(pid)!.name === name) applied++; } return ada.toasts().filter((t) => /Slow down/.test(t)).length; };
  const said = burst(100);
  ok(applied === 40 && said === 1, `of 100 changes in one instant ${applied} go through, with ${said} "Slow down"`);
  ada.got.length = 0;
  for (let i = 0; i < 60; i++) ada.raw({ t: 'inspect', x: -12, y: 0 });
  ada.raw({ t: 'sub', chunks: [[0, 0], [1, 0], [0, 1]] });
  ok(ada.got.filter((m) => m.t === 'road').length === 60 && ada.got.filter((m) => m.t === 'chunk').length === 3 && !ada.toasts().length, 'looking is not limited, even with the allowance spent');
  ben.got.length = 0; ben.raw({ t: 'parcel', id: w.parcelAt(-20, 112 * slotRow(slotOf(w, 'ben')!))!.id, name: 'Benville' });
  ok(!ben.toasts().length, 'one mayor\'s flood does not slow another');
  now += 1000; burst(100);
  ok(applied === 12, `a second later ${applied} more`);
  now += 3600_000; burst(100);
  ok(applied === 40, 'and after an hour a burst again, no bigger');
  now += 3600_000; burst(1); // a full allowance, less one
  now -= 600_000;
  const back = burst(100);
  ok(applied === 39 && back === 1, `the clock steps back ten minutes: the allowance is still there (${applied} go through)`);
  now += 1000; burst(100);
  ok(applied === 12, `and refills from then on (${applied} a second later)`);
  now -= 600_000; burst(100);
  ok(applied === 0, 'a step back with none left gives none either');
  now += 2000;
  const told = burst(100);
  // BUG: allowed() compares the clock with lastSlow, which is ahead of it after a step back: changes are dropped with nothing said until it catches up
  ok(applied === 24 && told === 1, `and two seconds on, those over the limit are still told to slow down (${100 - applied} dropped, ${told} told)`);
  const bot = bots.list[0] as unknown as { send(m: unknown): void; toasts: { msg: string }[]; id: string }, bp = [...w.parcels.values()].find((p) => p.owner === bot.id)!;
  let slow = 0, done = 0;
  for (let i = 0; i < 200; i++) { bot.send({ t: 'parcel', id: bp.id, name: `b${i}` }); if (bot.toasts.some((t) => /Slow down/.test(t.msg))) slow++; if (bp.name === `b${i}`) done++; }
  ok(!slow && done === 200, 'a bot is not limited');
  Date.now = real;
  const free = host(universe(2)).join('Ada');
  for (let i = 0; i < 100; i++) free.raw({ t: 'parcel', id: 1, name: `n${i}` });
  ok(!free.toasts().some((t) => /Slow down/.test(t)), 'and a game whose host sets no rate has no limit');
  const c = h.connect(), players = w.players.size;
  for (let i = 0; i < 31; i++) c.raw({ t: 'hello', name: '' });
  ok(c.shut.length === 1 && w.players.size === players, 'a connection that keeps saying hello is closed at the 31st');
}

// ================================================================================================================
part('save and load');
{
  const w = universe(8), h = host(w, { bots: 2 }, 40), bots = new Bots(h.game, 2);
  bots.start(); h.join('Ada'); h.join('Ben');
  const sat = bots.list.reduce((a, b) => a + b.moves, 0);
  for (let i = 0; i < 60; i++) { h.game.loop(); bots.tick(); }
  ok(sat === 0 && bots.list.every((b) => b.moves > 0), 'the bots play while there is a person on');
  const snap = JSON.parse(JSON.stringify(snapshotOf(w))) as Snapshot, v = worldFromSnapshot(snap)!;
  ok(JSON.stringify(v.universe) === JSON.stringify(w.universe) && JSON.stringify(v.charters) === JSON.stringify(w.charters), 'the layout and every charter (slot, road end, mayor) come back as they were');
  ok(v.charters[0] === v.charter, 'the first charter is still the world\'s own');
  ok(bots.list.every((b) => { const p = v.players.get(b.id)!; return p.bot && JSON.stringify(p.plan) === JSON.stringify(w.players.get(b.id)!.plan); }), 'the bots are still bots, their plans whole');
  let differ = 0; for (let y = -170; y < 290; y += 3) for (let x = -60; x < 90; x += 3) if (v.getTile(x, y) !== w.getTile(x, y)) differ++;
  ok(differ === 0, 'and the ground is the same, touched or not (the rises are part of the layout)');
  const h2 = host(v, { bots: 2 }, 40), players = v.players.size, charters = v.charters.length, moves = bots.list.map((b) => (v.players.get(b.id)!.plan as { moves: number }).moves);
  const bots2 = new Bots(h2.game, 2);
  ok(bots2.start() === 2 && v.players.size === players && v.charters.length === charters && bots2.list.every((b, i) => b.id === bots.list[i].id && slotOf(v, b.id) === slotOf(w, b.id)), 'the same bots sit down at the same charters, no player or charter made');
  for (let i = 0; i < 60; i++) { h2.game.loop(); bots2.tick(); }
  ok(bots2.list.every((b) => b.moves === 0), 'with nobody on they sit still');
  const back = h2.join('Ada');
  for (let i = 0; i < 60; i++) { h2.game.loop(); bots2.tick(); }
  ok(!!back.welcome, 'Ada comes back');
  ok(bots2.list.every((b, i) => { const p = v.players.get(b.id)!.plan as { moves: number; blocks: { bought: boolean }[] }; return p.moves > moves[i] && p.blocks[0].bought; }), 'and carry on from where they were');
  const ben = h2.join('Ben'), cy = h2.join('Cy');
  ok(JSON.stringify(ben.welcome?.home) === JSON.stringify(w.charterOf('ben')!.home) && [...v.parcels.values()].filter((p) => p.owner === 'ben').length === 1, 'a returning mayor gets their own road end');
  ok(slotOf(v, cy.id) === 4 && siteFaults(v).length === 0, `and a new one the next free slot (${slotOf(v, cy.id)}), joined to the rest`);
  const more = new Bots(h2.game, 4);
  ok(more.start() === 4 && new Set(v.charters.map((c) => c.owner)).size === v.charters.length && v.charters.every((c) => c.owner), 'started with two more bots, they take slots nobody has');
  ok(h2.net.roster().free === 0 || h2.net.roster().free === 8 - v.charters.length, `and the roster still counts right (${h2.net.roster().free} free of 8 with ${v.charters.length} taken)`);
}
{
  // an older save: one frontier, start/home/charter and nothing about a universe
  const w = new World(424242); seedFrontier(w);
  const h = host(w), ada = h.join('Ada'), bea = h.join('Bea');
  ok(slotOf(w, 'ada') === 0 && !w.charterOf('bea') && [...w.parcels.values()].length === 1 && JSON.stringify(bea.welcome?.home) === '[-10,0]' && !ada.welcome?.universe, 'a single frontier: the first gets the charter, the second none');
  const snap = JSON.parse(JSON.stringify(snapshotOf(w))) as Snapshot;
  ok(!('universe' in snap) && !('charters' in snap) && !!snap.home && Object.keys(snap.charter!).sort().join() === 'h,w,x,y', 'its save is the old one, field for field');
  const v = worldFromSnapshot(snap)!, h2 = host(v);
  ok(v.charters.length === 1 && v.charters[0].owner === 'ada' && v.charters[0].k === 0 && v.charter === v.charters[0] && v.charters[0].home.join() === '-10,0', 'it loads with one charter, held by its corner\'s owner');
  const ask = (n: Net, x: World, id: string, r: Rect) => n.ranks!.landRefusal(x.players.get(id)!, r);
  const cases: [string, Rect, RegExp | null][] = [['ada', { x: 12, y: 0, w: 4, h: 4 }, /charter is 32×32/], ['bea', { x: 60, y: 0, w: 6, h: 6 }, /held for Ada's charter, which grows to 96×96/], ['bea', { x: 66, y: 0, w: 6, h: 6 }, null], ['bea', { x: -34, y: 100, w: 4, h: 4 }, null], ['bea', { x: 0, y: 112, w: 4, h: 4 }, null]];
  ok(cases.every(([id, r, want]) => [ask(h.net, w, id, r), ask(h2.net, v, id, r)].every((got) => (want ? want.test(got ?? '') : got === null))), 'and its land rules are the old ones, before the save and after: no strip, no other slots');
  const e = reload((() => { const x = new World(9); seedFrontier(x); return x; })()), h3 = host(e);
  h3.join('First'); h3.join('Second');
  ok(slotOf(e, 'first') === 0 && !e.charterOf('second'), 'one saved before anybody came still has its charter to give, once');
  // sold back in the same session
  ada.send({ t: 'build', tool: 'bulldoze', tiles: line(-20, 0, -10, 0) }); ada.send({ t: 'recover', action: 'sell' }); ada.send({ t: 'buy', x: 0, y: 0, w: 4, h: 4 });
  // the charter remembers its holder after the land is sold: that must not shut them out
  ok(w.parcelAt(0, 0)?.owner === 'ada', `Ada, who sold her empty charter back, can buy land again on a single frontier as before ("${ada.toast().slice(0, 50)}...")`);
}

// ================================================================================================================
part('towns: each its own demand');
{
  type SimGuts = { recomputeStats(): void; growth(): void; spawnCitizen(b: unknown): void; vacantAt(y: number): number; jobs: number; population: number; children: number };
  /**
   * Two towns 112 tiles apart. South (y 0): shops and nobody in them. North (y 112): homes full of people and no work.
   * Each has empty lots for homes and for shops along its street. `level`: the shops' (more jobs).
   */
  const build = (uni: boolean, level: number) => {
    const w = uni ? universe(2) : (() => { const x = new World(424242); seedFrontier(x); return x; })();
    for (const [id, y0] of [['south', 0], ['north', 112]] as const) {
      const p = w.getOrCreatePlayer(id, id, 1e6); p.progress.housed = 5000; // no longer a young town: only the demand counts
      const q = { id: w.nextId++, owner: id, name: id, x: -10, y: y0 - 8, w: 48, h: 16, taxRate: 0.1, stats: emptyStats() };
      w.parcels.set(q.id, q);
      for (let y = q.y; y < q.y + q.h; y++) for (let x = q.x; x < q.x + q.w; x++) { w.setTile(x, y, packTile(Terrain.Grass, y === y0 || y === y0 + 4, 0, 0)); w.setParcelId(x, y, q.id); }
      for (let x = -9; x < 30; x++) {
        w.setTile(x, y0 - 1, packTile(Terrain.Grass, false, y0 ? Zone.Residential : Zone.Commercial, y0 ? 3 : level)); // the people, or the shops
        w.setTile(x, y0 + 1, packTile(Terrain.Grass, false, Zone.Residential, 0));
        w.setTile(x, y0 + 5, packTile(Terrain.Grass, false, Zone.Commercial, 0));
      }
    }
    const h = host(w), sim = h.game.sim as unknown as SimGuts;
    sim.recomputeStats();
    for (let x = -9; x < 30; x++) { const b = w.buildings.get(tileKey(x, 111))!; for (let i = 0; i < 40 && b.occupants < capacityOf(b.id, b.level); i++) sim.spawnCitizen(b); }
    for (const c of w.citizens.values()) if (c.job) w.quitJob(c); // nobody has found the other town's shops
    sim.recomputeStats();
    return { w, sim };
  };
  const grow = ({ w, sim }: ReturnType<typeof build>) => {
    for (let i = 0; i < 120; i++) sim.growth();
    const n = (y: number) => { let k = 0; for (let x = -9; x < 30; x++) if (w.sites.has(tileKey(x, y))) k++; return k; };
    return { southHomes: n(1), southShops: n(5), northHomes: n(113), northShops: n(117) };
  };
  const few = build(true, 1), adults = few.sim.population - few.sim.children;
  ok(adults > few.sim.jobs + 6 && few.sim.jobs > 6, `the world has more adults (${adults}) than jobs (${few.sim.jobs}), all the jobs in the south`);
  ok(few.sim.vacantAt(0) === few.sim.jobs && few.sim.vacantAt(112) === 0, `vacancies are the town's own: ${few.sim.vacantAt(0)} in the south, ${few.sim.vacantAt(112)} in the north`);
  const g = grow(few);
  ok(g.southHomes > 0, `homes go up in the south, which wants people (${g.southHomes} sites)`);
  ok(g.northHomes === 0, `and none in the north, which wants work (${g.northHomes})`);
  ok(g.northShops > 0 && g.southShops === 0, `shops the other way about (${g.northShops} north, ${g.southShops} south)`);
  const one = grow(build(false, 1));
  ok(one.southHomes === 0, 'the same two towns in a world that is no universe share one count: the south waits');
  const many = build(true, 3), g2 = (() => { const m = many.sim; return { over: m.jobs - (m.population - m.children) + 6 }; })();
  // enough shops for the world as a whole to want homes: more of them, by hand, in the south only
  if (g2.over <= 0) { for (let x = -9; x < 30; x++) for (const y of [-3, -4, -5, -6]) many.w.setTile(x, y, packTile(Terrain.Grass, false, Zone.Commercial, 3)); many.sim.recomputeStats(); }
  ok(many.sim.jobs > many.sim.population + 6, `now the world has more jobs (${many.sim.jobs}) than people (${many.sim.population}), still all in the south`);
  const g3 = grow(many);
  ok(g3.northHomes === 0 && g3.southHomes > 0, `the south's jobs grow no homes in the north (${g3.northHomes} north, ${g3.southHomes} south)`);
}

// ================================================================================================================
part('the server\'s mayors play only in company');
{
  const w = universe(8), h = host(w, { bots: 3 }, 40), bots = new Bots(h.game, 3);
  bots.start();
  const moves = () => bots.list.map((b) => (w.players.get(b.id)!.plan as { moves: number }).moves);
  /** a game day of loops, long enough for the slowest (a move every 12 game hours) to have a turn: how often each bot moved */
  const play = (always?: boolean) => { const was = moves(); for (let i = 0; i < TICKS_PER_DAY / 40; i++) { h.game.loop(); bots.tick(always); } return moves().map((n, i) => n - was[i]); };
  const none = (d: number[]) => d.every((n) => n === 0), all = (d: number[]) => d.length === 3 && d.every((n) => n > 0);
  const cwarn = console.warn; console.warn = () => {}; // slow ticks
  const alone = play();
  ok(none(alone) && h.net.mayorsOn === 0, `with nobody on, a game day passes and no bot moves (${alone})`);
  const page = h.connect(), idle = play();
  ok(h.net.connections === 1 && h.net.mayorsOn === 0 && none(idle), `a page that is connected but has not said hello is no company (${idle})`);
  page.raw({ t: 'hello', name: 'Ada' });
  const company = play();
  ok(h.net.mayorsOn === 1 && all(company), `once it joins as a mayor they all move (${company})`);
  const ben = h.join('Ben'); page.close();
  ok(h.net.mayorsOn === 1 && all(play()), 'and go on while one of two is still there');
  ben.close();
  const left = play();
  ok(h.net.mayorsOn === 0 && h.net.connections === 0 && none(left), `when the last disconnects they stop (${left})`);
  const forced = play(true);
  ok(all(forced), `tick(true), the head start, plays them with nobody on (${forced})`);
  console.warn = cwarn;
  const full = host(universe(2), { bots: 1 }), one = new Bots(full.game, 1); one.start(); full.join('Ada').close();
  const refused = full.join('Ben');
  ok(!refused.welcome && full.net.connections === 1 && full.net.mayorsOn === 0, 'someone refused by a full world is no company either');
  const show = host(universe(4), { spectate: true, bots: 1 }), seen = new Bots(show.game, 1); seen.start();
  ok(!!show.join('Visitor').welcome && show.net.mayorsOn === 0, 'nor is a visitor to a read-only one');
}

// ================================================================================================================
part('the server\'s mayors, four game days');
{
  // every toast a bot is sent goes through its recv: listened to here
  const errors: string[] = [], proto = BotMayor.prototype as unknown as { recv(d: string): void }, recv = proto.recv;
  proto.recv = function (this: BotMayor, d: string) { if (d.startsWith('{"t":"toast"')) { const m = JSON.parse(d) as { kind: string; msg: string }; if (m.kind === 'error') errors.push(`${this.name}: ${m.msg}`); } return recv.call(this, d); };
  const cerr = console.error, thrown: string[] = []; console.error = (...a) => { thrown.push(a.map(String).join(' ')); };
  const cwarn = console.warn; console.warn = () => {}; // slow ticks
  const w = universe(8), h = host(w, { bots: 3 }, 40), bots = new Bots(h.game, 3);
  ok(bots.start() === 3 && h.net.connections === 0, 'three are seated, and nobody is connected');
  const low = new Map(bots.list.map((b) => [b.id, Infinity]));
  const t0 = performance.now();
  for (let i = 0; i < (4 * TICKS_PER_DAY) / 40; i++) { h.game.loop(); bots.tick(true); for (const b of bots.list) low.set(b.id, Math.min(low.get(b.id)!, w.players.get(b.id)!.money)); }
  proto.recv = recv; console.error = cerr; console.warn = cwarn;
  for (const b of bots.list) {
    const p = w.players.get(b.id)!, k = slotOf(w, b.id)!, r = slotReserve(k, w.universe!);
    let roads = 0, lots = 0, people = 0;
    for (const q of w.parcels.values()) if (q.owner === b.id) { people += q.stats.population; for (let y = q.y; y < q.y + q.h; y++) for (let x = q.x; x < q.x + q.w; x++) { const t = w.getTile(x, y); if (isRoad(t)) roads++; else if (w.kindIdAt(x, y) >= Zone.Residential && w.kindIdAt(x, y) <= Zone.Office) lots++; } }
    ok(roads > 30 && lots >= 45 && people > 0 && low.get(b.id)! > 0, `${b.name} (slot ${k}): ${roads} road tiles, ${lots} lots, ${people} residents, a ${RANKS[p.ranks?.rank ?? 0].name}; the treasury's low $${Math.round(low.get(b.id)!)}`);
    ok([...w.parcels.values()].filter((q) => q.owner === b.id).every((q) => inRect(r, q.x, q.y) && inRect(r, q.x + q.w - 1, q.y + q.h - 1)) && JSON.stringify(charterRing(w.charterOf(b.id)!, TOP_RANK)) === JSON.stringify(r), '  all its land in its own reserve');
  }
  const land = errors.filter((e) => /Not your|held for|regional road|Buy this land/.test(e));
  ok(!land.length, `none of their moves was refused for the land it was on${land.length ? ` (${land.length}: ${land[0]})` : ''}`);
  ok(!errors.length && !thrown.length, `nor for anything else, and nothing threw${errors.length || thrown.length ? ` (${errors.length} refusals: ${errors.slice(0, 3).join('; ')}; ${thrown.length} errors: ${thrown[0] ?? ''})` : ''}`);
  const r = h.net.roster();
  ok(r.mayors.length === 3 && r.mayors.every((m) => m.bot && m.online && m.residents > 0) && r.free === 5 && r.max === 8, `the roster lists them as bots with their residents, ${r.free} of ${r.max} free for people`);
  ok(JSON.stringify(r.mayors.map((m) => m.home[1]).sort((a, b) => a - b)) === JSON.stringify([1, 2, 4].map((k) => slotSite(k, w.universe!).home[1]).sort((a, b) => a - b)), 'each at its own road end');
  h.join('Ada');
  ok(h.net.roster().free === 4 && h.net.connections === 1 && slotOf(w, 'ada') === 0 && bots.list.every((b, i) => b.id === botId(i)), 'a person who joins has slot 0 beside them, and is the one connection');
  ok(siteFaults(w).length === 0, 'and the regional road is whole after four days of building');
  console.log(`     (${((performance.now() - t0) / 1000).toFixed(0)} s)`);
}

console.log(failed ? `\n${passed} passed, ${failed} FAILED` : `\n${passed} passed, all ok`);
process.exit(failed ? 1 : 0);
