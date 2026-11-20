import {requestExpandedMode} from '@devvit/web/client'

// Desktop first for now: on a phone or tablet (coarse pointer, no hover) say so instead of offering Play.
const touchOnly =
  matchMedia('(pointer: coarse)').matches && !matchMedia('(hover: hover)').matches

const startBtn = document.getElementById('start-btn') as HTMLButtonElement
const note = document.getElementById('mobile-note') as HTMLParagraphElement
if (touchOnly) {
  startBtn.hidden = true
  note.hidden = false
} else {
  startBtn.addEventListener('click', ev => requestExpandedMode(ev, 'game'))
}
