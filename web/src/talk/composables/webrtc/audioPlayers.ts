// The players of the other members' audio. Safari starts no player that was made while its page is in the background: it
// waits until the page is in front again, without an error, and the voice of whoever comes meanwhile stays silent (after a
// restart of the server that is everybody). One that was loaded while the page was in front does start, also with nothing in
// it, and so does one that played before. So some are kept ready.
import { pageHidden } from '../../../shared/lib/pageVisibility'

/** How many voices may be new while the page is in the background, besides those that were there before. */
const READY = 8
/** No more are kept than a Talk has voices. */
const MOST = 100

const ready: HTMLAudioElement[] = []
const madeInFront = new WeakSet<HTMLAudioElement>()

function make(): HTMLAudioElement {
  const player = new Audio()
  if (!pageHidden.value) madeInFront.add(player)
  return player
}

/** Fills the stock, as long as the page is in front. */
export function keepPlayersReady() {
  while (!pageHidden.value && ready.length < READY) {
    const player = make()
    // Only made, it would wait like a new one.
    player.load()
    ready.push(player)
  }
}

/** A player for a voice that begins now. */
export function takePlayer(): HTMLAudioElement {
  return (pageHidden.value ? ready.shift() : undefined) ?? make()
}

/** The voice is gone: the player is emptied, and kept if it would start in the background. */
export function putPlayerBack(player: HTMLAudioElement) {
  player.pause()
  player.srcObject = null
  player.muted = false
  player.remove()
  if (madeInFront.has(player) && ready.length < MOST) ready.push(player)
}
