/**
 * Whether the input mode lets the microphone be heard now: not during a mic test, and with push to talk only while the
 * key is held. With voice activity the speaking gate closes it again below the threshold.
 */
export function micWanted(state: { isMicTesting: boolean; inputMode: string; isPttPressed: boolean }): boolean {
  return !state.isMicTesting && (state.inputMode !== 'ptt' || state.isPttPressed)
}

/**
 * The one place that decides whether the microphone track may carry audio.
 * A muted or deafened member never transmits, whatever else asks for the track.
 */
export function setMicTrackEnabled(
  track: { enabled: boolean } | undefined,
  wanted: boolean,
  state: { isMuted: boolean; isDeafened: boolean }
) {
  if (!track) return
  track.enabled = wanted && !state.isMuted && !state.isDeafened
}
