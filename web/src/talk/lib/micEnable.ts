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
