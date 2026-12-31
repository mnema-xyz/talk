// How loud the microphone is right now. It only listens: a browser that gives
// no meter still records, the bars are flat then.

export interface VoiceMeter {
  /** The loudest sample since about the last call, 0 to 1. */
  level: () => number
  close: () => void
}

const SILENT: VoiceMeter = { level: () => 0, close: () => undefined }

export function openVoiceMeter(stream: MediaStream): VoiceMeter {
  try {
    const context = new AudioContext()
    const analyser = context.createAnalyser()
    // 4096 samples are about 85 ms: nearly all between two looks 100 ms apart.
    analyser.fftSize = 4096
    context.createMediaStreamSource(stream).connect(analyser)
    const samples = new Float32Array(analyser.fftSize)
    return {
      level: () => {
        // Started by a finger that is still down, a context waits for the next gesture.
        if (context.state === 'suspended') void context.resume().catch(() => undefined)
        analyser.getFloatTimeDomainData(samples)
        return samples.reduce((top, sample) => Math.max(top, Math.abs(sample)), 0)
      },
      close: () => { void context.close().catch(() => undefined) }
    }
  } catch {
    return SILENT
  }
}
