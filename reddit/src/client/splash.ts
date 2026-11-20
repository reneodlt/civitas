import {requestExpandedMode} from '@devvit/web/client'

/**
 * The inline post: London from the showreel (public/showreel/, filmed by packages/client/scripts/showreel.mjs --set reddit)
 * behind the title and Play. The first clip's poster is in the page so it paints at once; the clips load after it and take
 * turns, crossfading. Muted, no sound until the player opens the game; paused while the post is off screen.
 */

type Clip = {name: string; caption: string}

// Desktop first for now: on a phone or tablet (coarse pointer, no hover) say so instead of offering Play.
const touchOnly =
  matchMedia('(pointer: coarse)').matches &&
  !matchMedia('(hover: hover)').matches

const startBtn = document.getElementById('start-btn') as HTMLButtonElement
const note = document.getElementById('mobile-note') as HTMLParagraphElement
if (touchOnly) {
  startBtn.hidden = true
  note.hidden = false
} else {
  startBtn.addEventListener('click', ev => requestExpandedMode(ev, 'game'))
}

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
if (!reduced) addEventListener('load', () => void reel())

async function reel(): Promise<void> {
  const box = document.querySelector('.reel') as HTMLDivElement
  const caption = document.getElementById('caption') as HTMLParagraphElement
  let clips: Clip[]
  try {
    clips = (
      (await (await fetch('showreel/manifest.json')).json()) as {clips: Clip[]}
    ).clips
  } catch {
    return // the poster stays
  }
  if (!clips.length) return
  const videos = clips.map(c => {
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.preload = 'auto'
    v.poster = `showreel/c-${c.name}.webp`
    v.src = `showreel/c-${c.name}.webm`
    box.append(v)
    return v
  })
  let i = 0
  const show = (k: number): void => {
    i = k
    for (const [j, v] of videos.entries()) v.classList.toggle('on', j === k)
    const v = videos[k] as HTMLVideoElement
    v.currentTime = 0
    void v.play().catch(() => {})
    caption.textContent = `London in Civitas · ${(clips[k] as Clip).caption}`
  }
  // each clip plays twice (they loop seamlessly), then the next one fades in
  let plays = 0
  for (const v of videos)
    v.addEventListener('ended', () => {
      if (++plays % 2 === 1 || videos.length === 1) {
        v.currentTime = 0
        void v.play().catch(() => {})
      } else show((i + 1) % videos.length)
    })
  const first = videos[0] as HTMLVideoElement
  first.addEventListener('canplay', () => show(0), {once: true})
  // nothing plays while the post is scrolled away or the tab is hidden
  const io = new IntersectionObserver(([e]) => {
    const v = videos[i] as HTMLVideoElement
    if (e?.isIntersecting && !document.hidden) void v.play().catch(() => {})
    else v.pause()
  })
  io.observe(document.body)
  document.addEventListener('visibilitychange', () => {
    const v = videos[i] as HTMLVideoElement
    if (document.hidden) v.pause()
    else void v.play().catch(() => {})
  })
}
