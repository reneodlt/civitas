/**
 * The top bar on a narrow window: when its chips do not fit (a laptop split screen, the Reddit app's expanded view at about
 * 724 px), the least-used ones move into a "more" menu at its right end, least important first, until the rest fit; as room
 * comes back they return to their places, last out first in. The chips are moved, not copied, so their ids, handlers, titles
 * and "on" states carry over, and code that shows or hides one (policies, ads) keeps working wherever it is.
 *
 * It adjusts one chip at a time and only on size changes (the window, the clock's text, a chip shown or hidden), so a bar
 * that fits costs one comparison.
 */

/** the chips that may move, the first to go first (problems and overlays last); the clock, money and local controls always stay */
const ORDER = ['perfBtn', 'audioBtn', 'feedbackBtn', 'light', 'newsBtn', 'linesBtn', 'chartsBtn', 'eduHeat', 'adsBtn', 'policiesBtn', 'mayorsBtn', 'soundBtn', 'under', 'techBtn', 'mapBtn', 'problemsBtn', 'heat'];

export function fitTopBar() {
  const found = document.getElementById('top');
  if (!found) return;
  const top: HTMLElement = found;
  const more = document.createElement('div');
  more.id = 'topMore';
  more.hidden = true;
  const toggle = document.createElement('button');
  toggle.className = 'chip';
  toggle.textContent = 'more ▾';
  toggle.title = 'More controls';
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.hidden = true;
  more.append(toggle, menu);
  top.append(more);
  toggle.addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; });
  menu.addEventListener('click', () => { menu.hidden = true; });
  document.addEventListener('pointerdown', (e) => { if (!more.contains(e.target as Node)) menu.hidden = true; });

  /** the chips in the menu, in the order they left, each with the element it stood before */
  const out: { el: HTMLElement; before: Node | null }[] = [];
  const fits = () => top.scrollWidth <= top.clientWidth + 1;
  const shown = (el: HTMLElement) => !el.hidden && getComputedStyle(el).display !== 'none';
  const setMore = () => { more.hidden = !out.some((o) => shown(o.el)); };

  function sendOne(): boolean {
    for (const id of ORDER) {
      const el = document.getElementById(id);
      if (!el || el.parentNode !== top || !shown(el)) continue;
      out.push({ el, before: el.nextSibling });
      menu.append(el);
      return true;
    }
    return false;
  }
  function bringOne(): boolean {
    const o = out.pop();
    if (!o) return false;
    top.insertBefore(o.el, o.before && o.before.parentNode === top ? o.before : more);
    return true;
  }

  let queued = false;
  function fit() {
    queued = false;
    more.hidden = false; // measure with the "more" chip in place when anything might be out
    if (!out.length) more.hidden = true;
    if (!fits()) {
      more.hidden = false;
      while (!fits() && sendOne()) { /* until it fits or nothing is left to move */ }
    } else {
      while (out.length) {
        bringOne();
        if (!out.length) more.hidden = true;
        if (!fits()) { more.hidden = false; sendOne(); break; }
      }
    }
    setMore();
  }
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(fit); } };

  const ro = new ResizeObserver(later);
  ro.observe(top);
  for (const el of top.children) ro.observe(el);
  new MutationObserver((recs) => {
    for (const r of recs) for (const n of r.addedNodes) if (n instanceof HTMLElement && n.parentNode === top) ro.observe(n);
  }).observe(top, { childList: true });
  fit();
}
