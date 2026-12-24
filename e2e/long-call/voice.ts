// A voice for a test microphone: syllables with a pitch of the member's own, so that every half second holds sound.
import { writeFileSync } from 'node:fs'

const RATE = 48_000
const SECONDS = 12
const SYLLABLE = 0.24

export function writeVoice(file: string, index: number): void {
  const pitch = 110 + index * 23
  const samples = new Int16Array(RATE * SECONDS)
  let phase = 0
  for (let i = 0; i < samples.length; i++) {
    const t = i / RATE
    const syllable = Math.floor(t / SYLLABLE)
    const within = (t % SYLLABLE) / SYLLABLE
    // Three quarters voice, one quarter near silence, soft edges, a melody that repeats after some seconds.
    const envelope = within < 0.75 ? Math.sin(Math.PI * within / 0.75) ** 0.5 : 0.03
    phase += 2 * Math.PI * pitch * (1 + 0.15 * Math.sin(syllable * 1.7)) / RATE
    const vowel = 0.5 * Math.sin(phase) + 0.3 * Math.sin(3 * phase + syllable) + 0.2 * Math.sin((5 + syllable % 4) * phase)
    samples[i] = Math.round(vowel * envelope * 0.55 * 32767)
  }
  const head = Buffer.alloc(44)
  head.write('RIFF', 0)
  head.writeUInt32LE(36 + samples.byteLength, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(RATE, 24)
  head.writeUInt32LE(RATE * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(samples.byteLength, 40)
  writeFileSync(file, Buffer.concat([head, Buffer.from(samples.buffer)]))
}
