import { DEFAULT_TAX, Zone, isBuildable, isRoad, packTile, terrainOf, ALL_TECH_IDS, Terrain, TICKS_PER_HOUR, MOTORWAY_KIND, planStructure, workOf, classByte, RoadCls, slotSite, slotRow, TRUNK_X, UNIVERSE_DEFAULT, type SlotSite } from '@msimcity/shared';
import { World, emptyStats, type Charter } from './world';
import { settleInteriors } from './sim/blocks';

/**
 * The Commons' streets (docs/roads.md "The Commons"): four bands of blocks between full-width streets, 4, 3, 6 and 4
 * tiles deep, each cut by its own cross streets so the blocks run 3, 4, 6 or 8 tiles long and the cross streets meet
 * the long ones at T-junctions, staggered from band to band, rather than a grid of equal 4×4 squares. `rows` are the
 * local y of the long streets (the edges included); `cross[i]` the local x of the cross streets in band i (between
 * rows i and i + 1), the west and east edges besides. Each block takes the next zone of `zones` in reading order.
 */
const COMMONS = {
  size: 22,
  rows: [0, 5, 9, 16, 21],
  cross: [[7, 16], [5, 12, 17], [5, 14], [7, 12, 16]],
  zones: [
    Zone.Residential, Zone.Commercial, Zone.Residential,
    Zone.Residential, Zone.Commercial, Zone.Residential, Zone.Office,
    Zone.Residential, Zone.Industrial, Zone.Commercial,
    Zone.Residential, Zone.Residential, Zone.Industrial, Zone.Commercial,
  ],
  /** services and a builders' yard at the corners, parking lots against a road: [lx, ly, kind] */
  civic: [[1, 1, Zone.Police], [15, 1, Zone.Fire], [1, 20, Zone.Hospital], [20, 20, Zone.Yard],
    [8, 2, Zone.Parking], [6, 7, Zone.Parking], [10, 10, Zone.Parking], [20, 13, Zone.Parking]] as [number, number, number][],
};

/** Is local tile (lx, ly) of the Commons a street, and which block (in reading order) is it in otherwise? */
function commonsCell(lx: number, ly: number): { road: true } | { road: false; block: number } {
  const { size, rows, cross } = COMMONS;
  if (lx === 0 || lx === size - 1 || rows.includes(ly)) return { road: true };
  const band = rows.findIndex((r, i) => ly > r && ly < rows[i + 1]);
  if (cross[band].includes(lx)) return { road: true };
  let block = 0;
  for (let b = 0; b < band; b++) block += cross[b].length + 1;
  return { road: false, block: block + cross[band].filter((c) => c < lx).length };
}

/**
 * A fresh world gets a small public "Commons" district around the origin so
 * there is immediately somewhere for citizens to live and work. It is owned by
 * a system player; real players buy land around it. Its streets are COMMONS's.
 */
export function seedCommons(w: World, built = 0) {
  const sys = w.getOrCreatePlayer('sys', 'Commons', 0);
  sys.color = 0x9e9e9e;
  sys.tech = [...ALL_TECH_IDS]; // the Commons has every technology, so it shows what the tree leads to
  const x0 = -11, y0 = -11, size = COMMONS.size;
  const parcel = { id: w.nextId++, owner: sys.id, name: 'The Commons', x: x0, y: y0, w: size, h: size, taxRate: DEFAULT_TAX, stats: emptyStats() };
  w.parcels.set(parcel.id, parcel);
  for (let ly = 0; ly < size; ly++) {
    for (let lx = 0; lx < size; lx++) {
      const x = x0 + lx, y = y0 + ly;
      w.setParcelId(x, y, parcel.id);
      const t = w.getTile(x, y);
      if (!isBuildable(t)) continue;
      const cell = commonsCell(lx, ly);
      if (cell.road) { w.setTile(x, y, packTile(terrainOf(t), true, 0, 0)); continue; }
      const zone = COMMONS.zones[cell.block % COMMONS.zones.length];
      // homes start built so the first citizens exist to staff the yard; everything else is built by them
      // (unless a dev start asks for a ready-made town)
      w.setTile(x, y, packTile(terrainOf(t), false, zone, built > 0 ? built : zone === Zone.Residential ? 1 : 0));
    }
  }
  // services and a builders' yard, already complete so the district works from day one
  for (const [lx, ly, kind] of COMMONS.civic) {
    const t = w.getTile(x0 + lx, y0 + ly);
    if (isBuildable(t)) w.setTile(x0 + lx, y0 + ly, packTile(terrainOf(t), false, kind, 1));
  }
  // each block's landlocked middle: a communal garden in a ring of homes, else deep plots from the frontage (sim/blocks.ts)
  settleInteriors(w, x0, y0, x0 + size - 1, y0 + size - 1, built);
  w.dirtyParcels.add(parcel.id);
}

/**
 * A frontier (docs/first-five.md section 0, start-from-zero option A): no Commons. One country road comes in from the
 * west and stops in the middle of what will be the first player's free FRONTIER_CHARTER² charter; at its far end stands
 * the gate (the motorway connection, kind 21) everyone arrives through. The clock starts at dawn. `World.start`,
 * `home` (the road end) and `charter` are saved with the world; net.ts grants the charter and FRONTIER_MONEY to the
 * first player who joins.
 *
 * In a universe (a World made with a UniverseDef, docs/multiplayer.md) this is slot 0 of many: the same road, gate and
 * charter, and openCharter lays the next one as each mayor after the first arrives.
 */
export function seedFrontier(w: World) {
  const site = slotSite(0, w.universe ?? UNIVERSE_DEFAULT); // slot 0 is the same whatever the pitch
  const charter = seedSite(w, site);
  w.start = 'frontier'; w.home = charter.home; w.charter = charter; w.charters = [charter];
  w.tick = 6 * TICKS_PER_HOUR; // dawn
}

/** One charter site: the country road from the gate to the road end, and the gate. Returns its charter, not yet anyone's. */
function seedSite(w: World, site: SlotSite): Charter {
  const { charter, home: end, gate: gateDoor } = site, y0 = end[1];
  // the country road, a causeway where the seed put water, from the tile in front of the gate to the road end
  // a country lane (shared/src/roadclass.ts): grass verges, no kerbs, taken slowly; the player's own streets join it
  for (let x = gateDoor[0] + 1; x <= end[0]; x++) { w.setTile(x, y0, packTile(Terrain.Grass, true, 0, 0)); w.setRoadClass(x, y0, classByte(RoadCls.Lane)); }
  // the gate: its door faces the road (east), the carriageways run off west; dry land under it
  for (let dx = -2; dx <= 0; dx++) for (let dy = -2; dy <= 2; dy++) { const t = w.getTile(gateDoor[0] + dx, y0 + dy); if (!isBuildable(t)) w.setTile(gateDoor[0] + dx, y0 + dy, packTile(Terrain.Grass, false, 0, 0)); }
  const v = planStructure(MOTORWAY_KIND, gateDoor[0], gateDoor[1], {
    tile: (x, y) => w.getTile(x, y), aux: (x, y) => w.auxAt(x, y), sub: (x, y) => w.subAt(x, y), land: () => null,
  }, 1);
  if (v.ok) w.placeStructure(v.placed, { work: workOf(MOTORWAY_KIND, 1), priority: 0, built: true });
  else console.warn(`frontier: the gate at (${gateDoor[0]}, ${gateDoor[1]}) could not be placed: ${v.reason}`);
  return { ...charter, home: [end[0], end[1]], k: site.k };
}

/**
 * A universe's charter on slot `k` (docs/multiplayer.md): the site gets its road in and gate, and the regional road is
 * carried from the nearest row already open to this one, so every town is on one road network from the day it is
 * founded. Null when the world is not a universe, the slot is beyond what it takes, or the slot is open already.
 */
export function openCharter(w: World, k: number): Charter | null {
  const u = w.universe;
  if (!u || w.start !== 'frontier' || !Number.isInteger(k) || k < 0 || k >= u.max || w.charters.some((c) => c.k === k)) return null;
  const site = slotSite(k, u), charter = seedSite(w, site);
  // the regional road: a country lane up the strip from this row to the nearest open one (a causeway over water)
  const rows = w.charters.map((c) => slotRow(c.k)), from = site.row;
  const to = rows.reduce((best, r) => (Math.abs(r - from) < Math.abs(best - from) ? r : best), rows[0] ?? from);
  const ya = Math.min(from, to) * u.pitch, yb = Math.max(from, to) * u.pitch;
  for (let y = ya; y <= yb; y++) {
    if (isRoad(w.getTile(TRUNK_X, y))) continue; // the crossing with a road in, or a stretch laid before
    w.setTile(TRUNK_X, y, packTile(Terrain.Grass, true, 0, 0)); w.setRoadClass(TRUNK_X, y, classByte(RoadCls.Lane));
  }
  w.charters.push(charter);
  return charter;
}
