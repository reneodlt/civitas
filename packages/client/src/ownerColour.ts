/**
 * The colour a mayor is shown in. A player's colour is their identity on screen: the line round their land, their
 * swatch in the mayors panel, their name in the top bar and on the map. It has to read as a thin line on grass and as
 * text on the dark panels alike, and a save may hold any colour (older worlds dealt navy, maroon and cream), so every
 * place that shows an owner's colour takes it through `displayColour`, and they all match.
 *
 * The colour keeps its hue; its lightness (OKLab L, which follows what the eye sees far better than HSL's) is brought
 * into LIGHT_MIN..LIGHT_MAX, and its chroma is kept, or cut to the most sRGB holds at the new lightness. A colour
 * already in the band comes back unchanged, so the server's palette (world.ts PALETTE, all inside it) is shown as dealt.
 * Not for a parcel's own colour, an advert's or a TV channel's: those were chosen for what they are.
 */
export const LIGHT_MIN = 0.62, LIGHT_MAX = 0.88;
/** a colour moved into the band lands this far inside it, so rounding to 8 bits cannot leave it outside (and a second pass changes nothing) */
const INSIDE = 0.004;

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** sRGB 0xRRGGBB to OKLab [L, a, b] (Björn Ottosson's matrices) */
export function oklab(hex: number): [number, number, number] {
  const r = toLinear(((hex >> 16) & 255) / 255), g = toLinear(((hex >> 8) & 255) / 255), b = toLinear((hex & 255) / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
/** OKLab to linear sRGB, each channel 0..1 when the colour is one sRGB can show */
function linearOf(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}
const inGamut = (c: [number, number, number]) => c.every((v) => v >= -1e-4 && v <= 1 + 1e-4);

const shown = new Map<number, number>();
/** The colour to show an owner in (see the note above): 0xRRGGBB in, 0xRRGGBB out, the same number when it already reads. */
export function displayColour(hex: number): number {
  hex &= 0xffffff;
  let out = shown.get(hex);
  if (out !== undefined) return out;
  const [L, a, b] = oklab(hex);
  if (L >= LIGHT_MIN && L <= LIGHT_MAX) out = hex;
  else {
    const L2 = L < LIGHT_MIN ? LIGHT_MIN + INSIDE : LIGHT_MAX - INSIDE;
    // the chroma it had, or as much of it as sRGB has at this lightness and hue (a grey stays grey: its chroma is nothing)
    let k = 1;
    if (!inGamut(linearOf(L2, a, b))) {
      let lo = 0, hi = 1;
      for (let i = 0; i < 20; i++) { const mid = (lo + hi) / 2; if (inGamut(linearOf(L2, a * mid, b * mid))) lo = mid; else hi = mid; }
      k = lo;
    }
    const [r, g, bl] = linearOf(L2, a * k, b * k).map((v) => Math.round(toSrgb(Math.min(1, Math.max(0, v))) * 255));
    out = (r << 16) | (g << 8) | bl;
  }
  if (shown.size > 4096) shown.clear(); // owners are few; a parcel editor trying colours must not grow this for ever
  shown.set(hex, out);
  return out;
}
/** `displayColour` as a CSS colour */
export const displayCss = (hex: number) => '#' + displayColour(hex).toString(16).padStart(6, '0');
