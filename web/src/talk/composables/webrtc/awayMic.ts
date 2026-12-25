// A phone may take the microphone from a page that is not in front: the capture stays open and gives nothing. Chrome on
// Android hands out silence some seconds after the member went to another app or locked the phone, and says so nowhere;
// web views on the iPhone mute the track. The others then see a member who seems to be there and does not answer, so for
// that time the member counts as muted for them. Safari and desktop browsers go on recording: whether the microphone
// gives anything decides, never the name of the browser.
import { ref, type Ref } from 'vue'
import { t } from '../../../i18n'
import { pageHidden } from '../../../shared/lib/pageVisibility'
import { useToastStore } from '../../../stores/toast'
import type { Cx } from './state'

/** What the raw capture gives: sound, digital silence, or nothing because the track is muted; null when it cannot be told. */
export type RawSound = 'sound' | 'silence' | 'hardware' | null

/** This long nothing at all from a capture in the background: a quiet room still gives noise. */
const SILENT_MS = 3000
/** A microphone that is silent for longer than this in front (a gate of its own) says nothing by its silence. */
const PAUSE_MS = 1000
/** A microphone that was just opened or given back stutters at first: for this long after its first sound pauses mean nothing. */
const SETTLE_MS = 5000
/** The sound may be back an instant before the page knows that it is in front. */
const JUST_NOW_MS = 1000

export interface AwayMic {
  /** The others see me as muted because the page is not in front and the microphone gives nothing. */
  marked: Ref<boolean>
  /** The capture gave sound in front, without silent pauses: its silence means something. */
  gives: boolean
  pauses: boolean
  /** The first sound since the capture started or the page came back; 0 while it is still on its way. */
  soundFrom: number
  silentSince: number
  liftedAt: number
}

export const createAwayMic = (): AwayMic => ({ marked: ref(false), gives: false, pauses: false, soundFrom: 0, silentSince: 0, liftedAt: 0 })

/** Another capture: what the one before was like says nothing about it. */
export function resetAwayWatch(away: AwayMic) {
  Object.assign(away, { gives: false, pauses: false, soundFrom: 0, silentSince: 0 })
}

function lookInFront(away: AwayMic, sound: RawSound, now: number) {
  if (sound === 'sound') {
    away.soundFrom ||= now
    away.gives = !away.pauses
  }
  if (sound !== 'silence') away.silentSince = 0
  if (!away.soundFrom || now - away.soundFrom < SETTLE_MS) return
  if (sound === 'hardware') away.gives = false
  if (sound !== 'silence') return
  away.silentSince ||= now
  if (now - away.silentSince <= PAUSE_MS) return
  away.pauses = true
  away.gives = false
}

function lookBehind(away: AwayMic, sound: RawSound, now: number) {
  if (!away.gives || !sound) return
  if (sound === 'sound') {
    away.silentSince = 0
    if (!away.marked.value) return
    // It records here after all.
    away.marked.value = false
    away.gives = false
    away.liftedAt = now
    return
  }
  away.silentSince ||= now
  if (sound === 'hardware' || now - away.silentSince >= SILENT_MS) away.marked.value = true
}

function backInFront(away: AwayMic, now: number) {
  if (!away.marked.value && now - away.liftedAt > JUST_NOW_MS) return
  away.marked.value = false
  away.liftedAt = 0
  away.silentSince = 0
  // Some phones take seconds to give the microphone back.
  away.soundFrom = 0
  away.gives = true
  useToastStore().info(t('voice.unheardAway'))
}

/** One look at the raw capture; `sound` is null for a member who does not speak anyway (muted, push to talk, microphone test). */
export function watchMicAway({ st }: Cx, sound: RawSound, now = Date.now()) {
  const away = st.awayMic
  if (pageHidden.value) return lookBehind(away, sound, now)
  backInFront(away, now)
  lookInFront(away, sound, now)
}
