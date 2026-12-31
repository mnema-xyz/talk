// The playback of one voice message. The file is asked for on the first tap
// and not before; one message plays at a time; joining a Talk pauses it, and
// nothing here ever starts it by itself. The members' page and the guests'
// page say which Talk they are in; this file knows neither's stores.

import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { classifyMediaFailure, knownGone } from '../lib/mediaStatus'

export const SPEEDS = [1, 1.5, 2] as const
/** How long a tap may wait for sound, without a byte arriving, before it failed. */
export const STALL_MS = 20_000
/**
 * How many paused messages keep their file, besides the one that plays. Each is
 * a media player of the browser, which has a limit per page (about 75, shared
 * with every video). A reader goes back and forth between a few; the others ask
 * for the file again and go on from the same place.
 */
export const KEPT_PAUSED = 3

// 'gone': the file was deleted or is not there; 'failed': anything else.
export type VoiceStatus = 'idle' | 'loading' | 'playing' | 'failed' | 'gone'

type Speed = (typeof SPEEDS)[number]

type Player = {
  url: () => string
  seconds: () => number
  inTalk: () => boolean
  status: Ref<VoiceStatus>
  position: Ref<number>
  measured: Ref<number>
  speed: Ref<Speed>
  audio: HTMLAudioElement | null
  // Whether a tap asked for sound that has not been stopped since.
  wanted: boolean
  attempt: number
  stall: ReturnType<typeof setTimeout> | undefined
}

const total = (player: Player) => Math.max(player.seconds(), player.measured.value)

// The player that may be heard; starting another stops it.
let active: Player | null = null
// Paused players that still hold their file, the longest paused first.
const paused: Player[] = []

function forget(player: Player) {
  const at = paused.indexOf(player)
  if (at >= 0) paused.splice(at, 1)
}

/** A paused player keeps its file until enough others were paused after it. */
function keep(player: Player) {
  forget(player)
  if (!player.audio?.getAttribute('src')) return
  paused.push(player)
  while (paused.length > KEPT_PAUSED) drop(paused.shift()!)
}

function armStall(player: Player) {
  clearTimeout(player.stall)
  player.stall = setTimeout(() => fail(player), STALL_MS)
}

/** Lets go of the file, so the next tap asks for it afresh. */
function drop(player: Player) {
  player.audio?.removeAttribute('src')
  player.audio?.load()
}

function pause(player: Player) {
  player.wanted = false
  player.attempt++
  clearTimeout(player.stall)
  const audio = player.audio
  if (!audio) return
  audio.pause()
  // Stopped before anything arrived: do not go on loading behind the back.
  if (audio.readyState === 0) drop(player)
  keep(player)
  if (player.status.value === 'loading' || player.status.value === 'playing') player.status.value = 'idle'
}

function fail(player: Player) {
  if (!player.wanted) return
  release(player)
  player.status.value = 'failed'
  void classifyMediaFailure(player.url()).then(why => {
    if (why === 'gone' && player.status.value === 'failed') player.status.value = 'gone'
  })
}

/** This one is to be heard now; whichever was, stops. */
function claim(player: Player) {
  if (active && active !== player) pause(active)
  active = player
  player.wanted = true
}

function onPlaying(player: Player) {
  // A late "playing" after a pause must not show the pause icon.
  if (!player.wanted || player.audio?.paused) return
  clearTimeout(player.stall)
  player.status.value = 'playing'
}

function onWaiting(player: Player) {
  if (!player.wanted) return
  player.status.value = 'loading'
  armStall(player)
}

// A headset or lock screen key can start the element too. In a Talk only a
// tap on the player does, and a released element cannot resume.
function onPlay(player: Player) {
  const audio = player.audio
  // The element says "play" late as well; a tap that stopped it since counts.
  if (player.wanted || audio?.paused) return
  if (player.inTalk() || !audio?.getAttribute('src')) audio?.pause()
  else claim(player)
}

// Stopped from outside: a phone call, a media key, another app.
function onPause(player: Player) {
  const audio = player.audio
  // The element says "pause" late; a tap since then counts.
  if (!audio?.paused || audio.ended) return
  player.wanted = false
  clearTimeout(player.stall)
  if (player.status.value === 'loading' || player.status.value === 'playing') player.status.value = 'idle'
  keep(player)
}

function onEnded(player: Player) {
  player.wanted = false
  clearTimeout(player.stall)
  player.position.value = 0
  player.status.value = 'idle'
  drop(player)
  forget(player)
  if (active === player) active = null
}

function onTime(player: Player) {
  const audio = player.audio
  if (audio && audio.readyState > 0 && !audio.ended) player.position.value = Math.min(audio.currentTime, total(player))
}

function applySpeed(player: Player) {
  const audio = player.audio
  if (!audio) return
  audio.defaultPlaybackRate = player.speed.value
  audio.playbackRate = player.speed.value
}

function element(player: Player): HTMLAudioElement {
  if (player.audio) return player.audio
  const audio = new Audio()
  player.audio = audio
  audio.addEventListener('playing', () => onPlaying(player))
  audio.addEventListener('waiting', () => onWaiting(player))
  audio.addEventListener('progress', () => { if (player.status.value === 'loading') armStall(player) })
  audio.addEventListener('play', () => onPlay(player))
  audio.addEventListener('pause', () => onPause(player))
  audio.addEventListener('ended', () => onEnded(player))
  audio.addEventListener('timeupdate', () => onTime(player))
  audio.addEventListener('error', () => { if (audio.getAttribute('src')) fail(player) })
  // A jump made before the file was there, and the file's real length if longer.
  audio.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) player.measured.value = audio.duration
    if (player.position.value > 0) audio.currentTime = player.position.value
  })
  return audio
}

// Called from a tap, and play() in the same turn: an iPhone refuses it later.
function play(player: Player) {
  if (knownGone(player.url())) {
    player.status.value = 'gone'
    return
  }
  const el = element(player)
  claim(player)
  player.status.value = 'loading'
  armStall(player)
  if (!el.getAttribute('src')) el.src = player.url()
  applySpeed(player)
  const attempt = ++player.attempt
  el.play().catch((error: unknown) => onPlayRefused(player, attempt, error))
}

function onPlayRefused(player: Player, attempt: number, error: unknown) {
  if (attempt !== player.attempt) return
  const name = error instanceof DOMException ? error.name : ''
  // Paused again before it started, or the browser wants another tap.
  if (name === 'AbortError' || name === 'NotAllowedError') pause(player)
  else if (player.wanted) fail(player)
}

function seek(player: Player, to: number) {
  player.position.value = Math.min(Math.max(to, 0), total(player))
  if (player.audio && player.audio.readyState > 0) player.audio.currentTime = player.position.value
}

function nextSpeed(player: Player) {
  const at = SPEEDS.indexOf(player.speed.value)
  player.speed.value = SPEEDS[(at + 1) % SPEEDS.length] ?? SPEEDS[0]
  applySpeed(player)
}

function toggle(player: Player) {
  if (player.status.value === 'playing' || player.status.value === 'loading') pause(player)
  else play(player)
}

function release(player: Player) {
  pause(player)
  drop(player)
  forget(player)
  if (active === player) active = null
}

/** `talk` names the Talk the reader is in, or '' outside one. */
export function useVoicePlayer(url: () => string, seconds: () => number, talk: () => string) {
  const player: Player = {
    url, seconds, inTalk: () => Boolean(talk()),
    status: ref<VoiceStatus>(knownGone(url()) ? 'gone' : 'idle'),
    position: ref(0), measured: ref(0), speed: ref<Speed>(SPEEDS[0]),
    audio: null, wanted: false, attempt: 0, stall: undefined
  }
  const duration = computed(() => total(player))
  watch(talk, channel => { if (channel) pause(player) })
  onBeforeUnmount(() => release(player))
  return {
    status: player.status,
    position: player.position,
    duration,
    speed: player.speed,
    toggle: () => toggle(player),
    seek: (to: number) => seek(player, to),
    release: () => release(player),
    nextSpeed: () => nextSpeed(player)
  }
}

/** Silences whatever plays: a microphone is about to record. */
export function pauseVoicePlayback() {
  if (active) pause(active)
}
