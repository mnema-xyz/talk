// The parts of the voice message player the preview of a recording uses too.
import { pauseVoicePlayback, useVoicePlayer } from '../../shared/composables/useVoicePlayer'
import { spokenLength, voiceFile } from '../../shared/lib/voiceMessage'
import { useVoiceStore } from '../../stores/voice'
import { t } from '../../i18n'
import type { VoiceRecording } from './voiceRecordings'

export { pauseVoicePlayback }

/** Plays a recording that has not left the device. */
export function useRecordingPlayer(recording: () => VoiceRecording) {
  const voice = useVoiceStore()
  return useVoicePlayer(() => recording().url, () => recording().seconds, () => voice.currentChannelId ?? '')
}

/** The heights of the preview's bars, as the sent message will show them. A recording always has a length and its 64 bytes. */
export function recordingBars({ seconds, peaks }: VoiceRecording): number[] {
  return voiceFile({ voice_ms: seconds * 1000, voice_peaks: peaks })!.bars
}

/** A length as a screen reader says it. */
export const sayLength = (seconds: number) => spokenLength(seconds, t)
