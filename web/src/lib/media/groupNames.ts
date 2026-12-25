import { toBase64, fromBase64, type Claim } from './lineMessages'

// How the members and the server speak of a state and of a package without
// showing what is in them (doc/talk-lead.md, "States, proofs and names").

const encoder = new TextEncoder()

async function digest(...parts: Uint8Array[]): Promise<string> {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
  let at = 0
  for (const part of parts) {
    joined.set(part, at)
    at += part.byteLength
  }
  return toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', joined)))
}

/** Only a member of the state can make it: it goes to the server, and to nobody else. */
export function proofOf(epochAuthenticator: Uint8Array): Promise<string> {
  return digest(encoder.encode('mnema-group-proof-v1'), epochAuthenticator)
}

/** What everybody may know of a state. Its run was read by lineMessages.ts, and the proof is one of proofOf. */
export function nameOf({ run, number, proof }: Claim): Promise<string> {
  const eightBytes = new Uint8Array(8)
  new DataView(eightBytes.buffer).setBigUint64(0, BigInt(number))
  return digest(encoder.encode('mnema-group-name-v1'), fromBase64(run) as Uint8Array, eightBytes, fromBase64(proof) as Uint8Array)
}

export function packageIdOf(wire: Uint8Array): Promise<string> {
  return digest(wire)
}
