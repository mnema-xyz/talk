// The playback of one voice message. The file is asked for on the first tap
// and not before; one message plays at a time; joining a Talk pauses it, and
// nothing here ever starts it by itself.

import { onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { classifyMediaFailure } from '../../shared/lib/mediaStatus'
import { useVoiceStore } from '../../stores/voice'

export const SPEEDS = [1, 1.5, 2] as const
/** How long a tap may wait for sound, without a byte arriving, before it failed. */
export const STALL_MS = 20_000

// 'gone': the file was deleted or is not there; 'failed': anything else.
export type VoiceStatus = 'idle' | 'loading' | 'playing' | 'failed' | 'gone'

type Speed = (typeof SPEEDS)[number]

type Player = {
  url: () => string
  seconds: () => number
  inTalk: () => boolean
  status: Ref<VoiceStatus>
  position: Ref<number>
  speed: Ref<Speed>
  audio: HTMLAudioElement | null
  // Whether a tap asked for sound that has not been stopped since.
  wanted: boolean
  stall: ReturnType<typeof setTimeout> | undefined
}

// The player that may be heard; starting another stops it.
let active: Player | null = null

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
  clearTimeout(player.stall)
  const audio = player.audio
  if (!audio) return
  audio.pause()
  // Stopped before anything arrived: do not go on loading behind the back.
  if (audio.readyState === 0) drop(player)
  if (player.status.value === 'loading' || player.status.value === 'playing') player.status.value = 'idle'
}

function fail(player: Player) {
  if (!player.wanted && player.status.value !== 'idle') return
  pause(player)
  drop(player)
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
// tap on the player does.
function onPlay(player: Player) {
  const audio = player.audio
  // The element says "play" late as well; a tap that stopped it since counts.
  if (player.wanted || audio?.paused) return
  if (player.inTalk()) audio?.pause()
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
}

function onEnded(player: Player) {
  player.wanted = false
  clearTimeout(player.stall)
  player.position.value = 0
  player.status.value = 'idle'
}

function onTime(player: Player) {
  const audio = player.audio
  if (audio && audio.readyState > 0) player.position.value = Math.min(audio.currentTime, player.seconds())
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
  // A jump made before the file was there.
  audio.addEventListener('loadedmetadata', () => { if (player.position.value > 0) audio.currentTime = player.position.value })
  return audio
}

// Called from a tap, and play() in the same turn: an iPhone refuses it later.
function play(player: Player) {
  const el = element(player)
  claim(player)
  player.status.value = 'loading'
  armStall(player)
  if (!el.getAttribute('src')) el.src = player.url()
  applySpeed(player)
  el.play().catch((error: unknown) => onPlayRefused(player, error))
}

function onPlayRefused(player: Player, error: unknown) {
  const name = error instanceof DOMException ? error.name : ''
  // Paused again before it started, or the browser wants another tap.
  if (name === 'AbortError' || name === 'NotAllowedError') pause(player)
  else if (player.wanted) fail(player)
}

function seek(player: Player, to: number) {
  player.position.value = Math.min(Math.max(to, 0), player.seconds())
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
  if (active === player) active = null
}

export function useVoicePlayer(url: () => string, seconds: () => number) {
  const voice = useVoiceStore()
  const player: Player = {
    url, seconds, inTalk: () => Boolean(voice.currentChannelId),
    status: ref<VoiceStatus>('idle'), position: ref(0), speed: ref<Speed>(SPEEDS[0]),
    audio: null, wanted: false, stall: undefined
  }
  watch(() => voice.currentChannelId, channel => { if (channel) pause(player) })
  onBeforeUnmount(() => release(player))
  return {
    status: player.status,
    position: player.position,
    speed: player.speed,
    toggle: () => toggle(player),
    seek: (to: number) => seek(player, to),
    pause: () => pause(player),
    nextSpeed: () => nextSpeed(player)
  }
}
