import { FRONTIER_CHARTER } from './constants';
import { TOP_RANK, charterRing } from './ranks';

/**
 * A universe (docs/multiplayer.md): one shared frontier world with a charter for every mayor. Where the single-player
 * frontier (docs/first-five.md section 0) has one road in, one gate and one free charter at the origin, a universe has a
 * column of them, `pitch` tiles apart north and south of the origin, each with its own gate, and one regional road
 * running past every gate so the towns are joined. Each site is slot `k`; a mayor who joins takes the lowest free one,
 * so the world fills from the middle outwards and a newcomer always has neighbours.
 *
 * Everything here is a pure function of the definition, which is saved with the world: the terrain (a dry rise under
 * every site, as the origin has), the land held for each charter as it grows with rank, and the strip kept for the
 * regional road never move under a save. Both sides read it: the server seeds and enforces, the client draws the map.
 */
export interface UniverseDef {
  /** tiles between one charter's road in and the next */
  pitch: number;
  /** the most mayors (people and bots) the world takes */
  max: number;
}

/** The pitch leaves 16 tiles of open country between two charters grown to their City ring (96 tiles). */
export const UNIVERSE_DEFAULT: UniverseDef = { pitch: 112, max: 16 };
export const UNIVERSE_MAX_MAYORS = 64;

export const isUniverseDef = (u: unknown): u is UniverseDef =>
  typeof u === 'object' && u !== null && Number.isInteger((u as UniverseDef).pitch) && (u as UniverseDef).pitch >= 104 && (u as UniverseDef).pitch <= 512
  && Number.isInteger((u as UniverseDef).max) && (u as UniverseDef).max >= 1 && (u as UniverseDef).max <= UNIVERSE_MAX_MAYORS;

/** Slot k's row: 0, 1, -1, 2, -2, ... so the sites nearest the origin are taken first. */
export const slotRow = (k: number) => (k === 0 ? 0 : k % 2 ? (k + 1) / 2 : -k / 2);
/** The slot on row r (the inverse of slotRow). */
export const rowSlot = (r: number) => (r > 0 ? 2 * r - 1 : -2 * r);
/** The southernmost and northernmost rows a universe of `max` mayors uses (rows run along y). */
export const universeRows = (u: UniverseDef): [number, number] => [-Math.floor((u.max - 1) / 2), Math.floor(u.max / 2)];

export interface SlotSite {
  k: number; row: number;
  /** the free charter (FRONTIER_CHARTER a side), as seedFrontier lays the origin's */
  charter: { x: number; y: number; w: number; h: number };
  /** the road end inside the charter, where a new mayor first looks */
  home: [number, number];
  /** the gate's door: the motorway connection everyone arrives through */
  gate: [number, number];
}

const HALF = FRONTIER_CHARTER / 2;
/** A charter's west edge, the same for every slot (the origin's, seed.ts seedFrontier). */
export const CHARTER_X = -HALF - 4;
/** The gate's door stands this far west of the charter, and the regional road crosses the road in three tiles east of it. */
export const GATE_X = CHARTER_X - 14;
export const TRUNK_X = GATE_X + 3;
/** Land kept for the regional road and the gates, for every row: nobody buys or builds between these columns. */
export const STRIP_X0 = GATE_X - 4, STRIP_X1 = TRUNK_X;

export function slotSite(k: number, u: UniverseDef): SlotSite {
  const row = slotRow(k), y0 = row * u.pitch;
  return {
    k, row,
    charter: { x: CHARTER_X, y: y0 - HALF, w: FRONTIER_CHARTER, h: FRONTIER_CHARTER },
    home: [CHARTER_X + Math.floor(FRONTIER_CHARTER / 3), y0],
    gate: [GATE_X, y0],
  };
}

/** The land slot k's charter reaches at the top rank: held for its mayor from the start, whoever that turns out to be. */
export const slotReserve = (k: number, u: UniverseDef) => charterRing(slotSite(k, u).charter, TOP_RANK);

/** Is (x, y) on the strip kept for the regional road and the gates? */
export const onStrip = (x: number) => x >= STRIP_X0 && x <= STRIP_X1;

/**
 * The slot whose reserve holds tile (x, y), or -1: open country (or the strip, see onStrip). Reserves are `pitch` apart
 * and less than `pitch` tall, so at most one row can hold a tile.
 */
export function slotAt(x: number, y: number, u: UniverseDef): number {
  const row = Math.round(y / u.pitch), [r0, r1] = universeRows(u);
  if (row < r0 || row > r1) return -1;
  const k = rowSlot(row), r = slotReserve(k, u);
  return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h ? k : -1;
}

/** The first slot whose reserve the rectangle touches and `mine` does not name, or -1. */
export function slotHit(r: { x: number; y: number; w: number; h: number }, u: UniverseDef, mine = -1): number {
  const [r0, r1] = universeRows(u);
  for (let row = Math.max(r0, Math.floor(r.y / u.pitch) - 1); row <= Math.min(r1, Math.ceil((r.y + r.h) / u.pitch) + 1); row++) {
    const k = rowSlot(row);
    if (k === mine) continue;
    const q = slotReserve(k, u);
    if (r.x < q.x + q.w && r.x + r.w > q.x && r.y < q.y + q.h && r.y + r.h > q.y) return k;
  }
  return -1;
}

/**
 * The town a tile belongs to, as an index from 0: its nearest row. Each town keeps its own count of people and jobs
 * (server sim/simulation.ts), so a newcomer's first homes answer to their own shops and not to the whole world's.
 */
export function townAt(y: number, u: UniverseDef): number {
  const [r0, r1] = universeRows(u);
  return Math.max(r0, Math.min(r1, Math.round(y / u.pitch))) - r0;
}
export const townCount = (u: UniverseDef) => { const [r0, r1] = universeRows(u); return r1 - r0 + 1; };

/** One mayor on the roster a server publishes (`GET /api/universe`) and sends with the players. */
export interface MayorInfo {
  name: string; color: number; online: boolean;
  /** played by the server, not a person */
  bot?: boolean;
  /** index into RANKS */
  rank: number;
  residents: number;
  /** the road end of their charter */
  home: [number, number];
}
/** What a server says about its shared world before anyone signs in. */
export interface UniverseInfo {
  mayors: MayorInfo[];
  /** charters still free, and the most the world takes */
  free: number; max: number;
  day: number;
}
