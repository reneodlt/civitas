import { SimplexNoise } from './noise';
import { Terrain } from './tile';
import { universeRows, type UniverseDef } from './universe';

/**
 * Terrain is a pure function of (seed, x, y), so any chunk can be generated
 * on demand by the server, and the client could regenerate it too if needed.
 * A gentle bump around the origin guarantees the spawn area is dry land.
 * A universe (universe.ts) has the same rise under every charter site, so no mayor is dealt a lake.
 */
/** the middle of a charter along x (universe.ts CHARTER_X + half its side) */
const CX = -4;
export function makeTerrainSampler(seed: number, universe?: UniverseDef) {
  const noise = new SimplexNoise(seed);
  if (!universe) return (x: number, y: number): number => {
    let h = noise.fbm(x * 0.018, y * 0.018, 4);
    h += 0.45 * Math.exp(-(x * x + y * y) / (60 * 60));
    return h < -0.22 ? Terrain.Water : h < -0.14 ? Terrain.Sand : Terrain.Grass;
  };
  const P = universe.pitch, [r0, r1] = universeRows(universe);
  return (x: number, y: number): number => {
    let h = noise.fbm(x * 0.018, y * 0.018, 4);
    // the nearest row's rise and its neighbours' (one further off adds under a thousandth)
    const near = Math.round(y / P);
    for (let r = Math.max(r0, near - 1); r <= Math.min(r1, near + 1); r++) { const dy = y - r * P; h += 0.45 * Math.exp(-(x * x + dy * dy) / (60 * 60)); }
    // and a firmer one under the first charter itself (32 a side about x = CX): a pond there can part a new town's first
    // streets from each other, which ends a game before it starts. The land the charter grows into keeps its water.
    if (near >= r0 && near <= r1) { const dx = x - CX, dy = y - near * P; h += 0.6 * Math.exp(-(dx * dx + dy * dy) / (30 * 30)); }
    return h < -0.22 ? Terrain.Water : h < -0.14 ? Terrain.Sand : Terrain.Grass;
  };
}
