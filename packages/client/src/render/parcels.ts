import { Group, Mesh, BufferGeometry, Float32BufferAttribute, MeshBasicMaterial, Color, DoubleSide } from 'three';
import type { ParcelDTO, PlayerDTO } from '@msimcity/shared';
import { displayColour } from '../ownerColour';

/**
 * A straight run of an outline: from `a` to `b` along a row (`horiz`, at `at` = y) or a column (at `at` = x).
 * `inside` says which side of the line the land is on: 1 for the greater side (south of a row, east of a column),
 * -1 for the lesser. `cont` marks a run that carries straight on from the one before it on the same line, the land
 * having changed sides there (two rectangles that meet only at a corner): a ribbon has capped that end already.
 */
export interface OutlineRun { horiz: boolean; at: number; a: number; b: number; inside: 1 | -1; cont: boolean }
type Rect = { x: number; y: number; w: number; h: number };

/**
 * The outline of the union of non-overlapping rectangles: the stretches of their edges with the union on one side
 * only (a side two rectangles share is inside, not outline), merged into the longest straight runs that keep the
 * union on the same side. Per grid line, a sweep over the edges lying on it: O(n log n).
 */
export function unionOutline(rects: readonly Rect[]): OutlineRun[] {
  const out: OutlineRun[] = [];
  for (const horiz of [true, false]) {
    // per line: [from, to, side] intervals, side 1 for the union on the far side of the line, 2 for the near side
    const lines = new Map<number, [number, number, number][]>();
    const add = (at: number, a: number, b: number, side: number) => { let l = lines.get(at); if (!l) lines.set(at, (l = [])); l.push([a, b, side]); };
    for (const r of rects) {
      if (horiz) { add(r.y, r.x, r.x + r.w, 1); add(r.y + r.h, r.x, r.x + r.w, 2); }
      else { add(r.x, r.y, r.y + r.h, 1); add(r.x + r.w, r.y, r.y + r.h, 2); }
    }
    for (const [at, ivs] of lines) {
      const ev: [number, number][] = [];
      for (const [a, b, side] of ivs) { const bit = side === 1 ? 1 : 1 << 16; ev.push([a, bit], [b, -bit]); }
      ev.sort((p, q) => p[0] - q[0]);
      let cover = 0, start = 0, cont = false;
      let side: 1 | -1 | 0 = 0; // of the run being followed: the union on the far side, on the near side, or no run
      for (let i = 0; i < ev.length;) {
        const x = ev[i][0];
        for (; i < ev.length && ev[i][0] === x; i++) cover += ev[i][1];
        // outline where exactly one side is covered
        const far = (cover & 0xffff) > 0, near = (cover >> 16) > 0;
        const now = far === near ? 0 : far ? 1 : -1;
        if (now === side) continue;
        if (side) out.push({ horiz, at, a: start, b: x, inside: side, cont });
        cont = side !== 0 && now !== 0;
        start = x; side = now;
      }
    }
  }
  return out;
}

/** One triangle of a band: three corners (x, z) and how strong the band is at each. */
export type BandTri = (ax: number, az: number, aa: number, bx: number, bz: number, ba: number, cx: number, cz: number, ca: number) => void;

/**
 * The band along the inside of an outline: strongest at the boundary and fading inward, the way a political map tints
 * the edge of a country and leaves its middle alone. `profile` is the strength at the boundary and at each `step`
 * inward from it (nothing at `profile.length` steps and beyond), straight lines between; `step` should be a number
 * binary holds exactly (1, 1.5, 4), the lattice below being made of sums of it.
 *
 * The strength at a point is a function of its distance to the nearest piece of outline, the larger of the x and y
 * gaps, so the contours are the outline moved inward and corners come out mitred. It is worked out per vertex of a
 * lattice whose lines are the runs' own and each run's inward steps, and every vertex is shared by the cells round it:
 * no cell is drawn twice, so a convex corner has no brighter square and a concave one no notch, and a neck narrower
 * than two bands gets the nearer edge's strength, not the sum. Cells are found by walking inward from the outline
 * without crossing it, so nothing is drawn outside the shape, and only cells the band reaches are visited: the cost
 * follows the outline's length, not the area inside it.
 */
export function innerBand(runs: readonly OutlineRun[], step: number, profile: readonly number[], tri: BandTri): void {
  const K = profile.length, reach = K * step;
  if (!runs.length || !K) return;
  // the lattice
  const xset = new Set<number>(), yset = new Set<number>();
  for (const r of runs) {
    const along = r.horiz ? xset : yset, across = r.horiz ? yset : xset;
    along.add(r.a); along.add(r.b);
    for (let k = 0; k <= K; k++) across.add(r.at + r.inside * k * step);
  }
  const xs = [...xset].sort((p, q) => p - q), ys = [...yset].sort((p, q) => p - q), nx = xs.length;
  const xi = new Map<number, number>(), yi = new Map<number, number>();
  xs.forEach((v, i) => xi.set(v, i)); ys.forEach((v, i) => yi.set(v, i));
  // the outline as lattice edges (keyed like the cell south or east of them: i + j * nx), and the cells just inside it
  const rowEdge = new Set<number>(), colEdge = new Set<number>(), seen = new Set<number>(), todo: number[] = [];
  const visit = (cell: number) => { if (!seen.has(cell)) { seen.add(cell); todo.push(cell); } };
  for (const r of runs) {
    if (r.horiz) { const j = yi.get(r.at)!; for (let i = xi.get(r.a)!; xs[i] < r.b; i++) { rowEdge.add(i + j * nx); visit(i + (r.inside > 0 ? j : j - 1) * nx); } }
    else { const i = xi.get(r.at)!; for (let j = yi.get(r.a)!; ys[j] < r.b; j++) { colEdge.add(i + j * nx); visit((r.inside > 0 ? i : i - 1) + j * nx); } }
  }
  // the runs near any point: buckets `size` a side, each run in every bucket within the band's reach of it
  const size = Math.max(reach, 8), near = new Map<number, OutlineRun[]>();
  const bucket = (bx: number, by: number) => (bx + 0x100000) * 0x200000 + (by + 0x100000);
  for (const r of runs) {
    const x0 = (r.horiz ? r.a : r.at) - reach, x1 = (r.horiz ? r.b : r.at) + reach, y0 = (r.horiz ? r.at : r.a) - reach, y1 = (r.horiz ? r.at : r.b) + reach;
    for (let by = Math.floor(y0 / size); by <= Math.floor(y1 / size); by++) for (let bx = Math.floor(x0 / size); bx <= Math.floor(x1 / size); bx++) {
      const k = bucket(bx, by);
      let l = near.get(k); if (!l) near.set(k, (l = []));
      l.push(r);
    }
  }
  const known = new Map<number, number>();
  /** the band's strength at lattice vertex (i, j) */
  const at = (i: number, j: number) => {
    const key = i + j * nx;
    let s = known.get(key);
    if (s !== undefined) return s;
    const x = xs[i], y = ys[j];
    let d = Infinity;
    const l = near.get(bucket(Math.floor(x / size), Math.floor(y / size)));
    if (l) for (const r of l) {
      const u = r.horiz ? x : y, v = r.horiz ? y : x;
      d = Math.min(d, Math.max(Math.abs(v - r.at), r.a - u, u - r.b));
    }
    const t = d / step, n = Math.floor(t);
    s = n >= K ? 0 : profile[n] + ((n + 1 < K ? profile[n + 1] : 0) - profile[n]) * (t - n);
    known.set(key, s);
    return s;
  };
  const last = ys.length - 2;
  while (todo.length) {
    const cell = todo.pop()!, i = cell % nx, j = (cell - i) / nx;
    const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1);
    if (a + b + c + d <= 0) continue; // beyond the band: nothing to draw, and nothing past it either
    const x0 = xs[i], x1 = xs[i + 1], z0 = ys[j], z1 = ys[j + 1];
    // cut along the diagonal the strength changes along: that is where a corner's crease runs
    if (Math.abs(a - c) >= Math.abs(b - d)) { tri(x0, z0, a, x1, z0, b, x1, z1, c); tri(x0, z0, a, x1, z1, c, x0, z1, d); }
    else { tri(x0, z0, a, x1, z0, b, x0, z1, d); tri(x1, z0, b, x1, z1, c, x0, z1, d); }
    if (i > 0 && !colEdge.has(cell)) visit(cell - 1);
    if (i < nx - 2 && !colEdge.has(cell + 1)) visit(cell + 1);
    if (j > 0 && !rowEdge.has(cell)) visit(cell - nx);
    if (j < last && !rowEdge.has(cell + nx)) visit(cell + nx);
  }
}

/** The band's strength at the boundary and one and two tiles inside it; gone at three. Most of the weight is in the first tile. */
const BAND = [0.24, 0.09, 0.025];
/** the line round an owner's land: half its width in tiles and its opacity, for your own land and for anyone else's */
const LINE_MINE = { w: 0.11, a: 0.9 }, LINE_THEIRS = { w: 0.08, a: 0.8 };
/** a dark edge under the line, this much wider each side: a green mayor's line on grass and a pale one on sand still read */
const CASING = { extra: 0.03, a: 0.35, colour: 0x10141b };
/** the fill over all owned land while the Buy land tool is out, and the seconds it takes to come and go */
const LAND_FILL = 0.1, LAND_FADE = 0.15;
/** heights over the ground, in the order drawn */
const Y_FILL = 0.012, Y_BAND = 0.014, Y_CASING = 0.024, Y_LINE = 0.025, Y_SELECTED = 0.027;

/**
 * Ownership overlay: whose land is whose, said at its edge. Round each owner's land a line in their colour (thicker
 * and stronger round your own) and, just inside it, a soft band of the same colour that fades to nothing within three
 * tiles (`innerBand`); the ground further in is not tinted at all, so a town's grass, roads and zone colours look the
 * same whoever's they are. A fill over a whole charter said one fact, "this is X's", by dimming everything in it.
 * Only while the Buy land tool is out is all owned land filled, lightly, so what is taken and what is free read at once.
 *
 * A player's land bought as several rectangles reads as one shape: line and band follow the outline of the union of
 * the owner's parcels (`unionOutline`), not each rectangle. The selected parcel (or its estate) has a white outline.
 * Two meshes with per-vertex RGBA: the fill, drawn only in land mode, and everything else.
 */
export class ParcelsView {
  group = new Group();
  private fillMat = new MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: DoubleSide, opacity: 0 });
  private fills = new Mesh(new BufferGeometry(), this.fillMat);
  private edges = new Mesh(new BufferGeometry(), new MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: DoubleSide }));
  /** what was last drawn: a players message comes with every change of anyone's money, and almost none changes this */
  private sig = '';
  private land = false;
  private fade = 0;

  constructor() {
    this.fills.renderOrder = 1; this.edges.renderOrder = 2;
    this.fills.visible = false;
    this.group.add(this.fills, this.edges);
  }

  /** The Buy land tool came out or was put away: the fill fades in or out (`update`). */
  setLandMode(on: boolean) { this.land = on; }
  /** Once a frame: the land-mode fill's fade, by the material's opacity alone. */
  update(dt: number) {
    const to = this.land ? 1 : 0;
    if (this.fade === to) return;
    this.fade = to ? Math.min(1, this.fade + dt / LAND_FADE) : Math.max(0, this.fade - dt / LAND_FADE);
    this.fillMat.opacity = LAND_FILL * this.fade;
    this.fills.visible = this.fade > 0;
  }

  rebuild(parcels: Iterable<ParcelDTO>, players: Map<string, PlayerDTO>, me: string, selectedId: number) {
    const all = [...parcels];
    const byOwner = new Map<string, ParcelDTO[]>();
    let sig = `${me}/${selectedId}/`;
    for (const p of all) {
      sig += `${p.id},${p.owner},${p.x},${p.y},${p.w},${p.h},${p.group},${p.color};`;
      let l = byOwner.get(p.owner);
      if (!l) byOwner.set(p.owner, (l = []));
      l.push(p);
    }
    const shown = (owner: string) => displayColour(players.get(owner)?.color ?? 0xffffff); // the colour that reads as a line (ownerColour.ts)
    for (const o of byOwner.keys()) sig += `${o}=${shown(o)};`;
    if (sig === this.sig) return;
    this.sig = sig;

    const fp: number[] = [], fc: number[] = [], ep: number[] = [], ec: number[] = [];
    const col = new Color();
    const quad = (pos: number[], cols: number[], x0: number, z0: number, x1: number, z1: number, y: number, a: number) => {
      pos.push(x0, y, z0, x1, y, z0, x1, y, z1, x0, y, z0, x1, y, z1, x0, y, z1);
      for (let i = 0; i < 6; i++) cols.push(col.r, col.g, col.b, a);
    };
    /** a ribbon `w` either side of each run; rows reach over the corners, columns stop short of them, so no corner is drawn twice */
    const ribbon = (runs: OutlineRun[], w: number, y: number, a: number) => {
      for (const r of runs) {
        if (r.horiz) quad(ep, ec, r.cont ? r.a + w : r.a - w, r.at - w, r.b + w, r.at + w, y, a);
        else quad(ep, ec, r.at - w, r.a + w, r.at + w, r.b - w, y, a);
      }
    };
    // the land-mode fill: every parcel in the colour given it on the world map, else its owner's
    for (const p of all) { col.setHex(p.color ?? shown(p.owner)); quad(fp, fc, p.x, p.y, p.x + p.w, p.y + p.h, Y_FILL, 1); }
    // the bands first, then the lines over them, your own land's last so it is the one seen where two owners meet
    const outlines = [...byOwner].map(([owner, list]) => ({ owner, runs: unionOutline(list) })).sort((p, q) => Number(p.owner === me) - Number(q.owner === me));
    for (const o of outlines) {
      col.setHex(shown(o.owner));
      innerBand(o.runs, 1, BAND, (ax, az, aa, bx, bz, ba, cx, cz, ca) => {
        ep.push(ax, Y_BAND, az, bx, Y_BAND, bz, cx, Y_BAND, cz);
        ec.push(col.r, col.g, col.b, aa, col.r, col.g, col.b, ba, col.r, col.g, col.b, ca);
      });
    }
    for (const o of outlines) {
      const line = o.owner === me ? LINE_MINE : LINE_THEIRS;
      col.setHex(CASING.colour); ribbon(o.runs, line.w + CASING.extra, Y_CASING, CASING.a);
      col.setHex(shown(o.owner)); ribbon(o.runs, line.w, Y_LINE, line.a);
    }
    // the selected parcel, or the whole estate it is in (docs/world-map.md): its outline only, the ground inside stays as it is
    const selected = all.find((p) => p.id === selectedId);
    if (selected) { const g = selected.group; col.setHex(0xffffff); ribbon(unionOutline(g === undefined ? [selected] : all.filter((q) => q.group === g)), 0.2, Y_SELECTED, 0.95); }
    for (const [mesh, pos, cols] of [[this.fills, fp, fc], [this.edges, ep, ec]] as const) {
      const g = new BufferGeometry();
      g.setAttribute('position', new Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new Float32BufferAttribute(cols, 4));
      mesh.geometry.dispose();
      mesh.geometry = g;
    }
  }
}
