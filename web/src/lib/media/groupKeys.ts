import { mlsExporter, zeroOutUint8Array, type CiphersuiteImpl, type ClientState } from 'ts-mls'
import { FRAME_EPOCH_BYTES, MEDIA_EXPORTER_LABEL } from './bounds'
import { importEpochKey, importFrameSigner, type EpochKeys } from './frame'
import { frameVerifiers, leafIdentities, sameBytes } from './groupTree'
import { safetyCode, type MediaVerification } from './verify'

/** What a member seals, opens and compares with in one state of the group. */
export interface EpochMaterial {
  epoch: number
  key: EpochKeys
  verification: MediaVerification
}

/**
 * The keys of a state, or null when media must not be keyed from it: it is
 * another group's, this browser lacks Ed25519, or an identity holds two leaves
 * (or a leaf nobody can read), where a leaf would have to be picked.
 */
export async function epochMaterial(state: ClientState, groupId: Uint8Array, userId: string, cs: CiphersuiteImpl): Promise<EpochMaterial | null> {
  const epoch = state.groupContext.epoch
  if (!sameBytes(state.groupContext.groupId, groupId) || epoch < 0n || epoch > 0xffffffffn) return null
  const raw = await mlsExporter(state.keySchedule.exporterSecret, MEDIA_EXPORTER_LABEL, groupId, FRAME_EPOCH_BYTES, cs)
  try {
    const key = await importEpochKey(raw)
    const code = await safetyCode(state.keySchedule.epochAuthenticator)
    const signer = await importFrameSigner(state.signaturePrivateKey)
    const verifiers = await frameVerifiers(state)
    const members = leafIdentities(state).sort()
    if (!key || !code || !signer || !verifiers?.has(userId)) return null
    if (members.includes('') || new Set(members).size !== members.length) return null
    return { epoch: Number(epoch), key: { key, signer, verifiers }, verification: { epoch: Number(epoch), code, members } }
  } finally {
    zeroOutUint8Array(raw)
  }
}

export function stateSecrets(state: ClientState): Uint8Array[] {
  const schedule = state.keySchedule
  return [
    schedule.exporterSecret, schedule.senderDataSecret, schedule.externalSecret, schedule.confirmationKey,
    schedule.membershipKey, schedule.resumptionPsk, schedule.epochAuthenticator, schedule.initSecret,
    state.signaturePrivateKey, state.confirmationTag,
    ...Object.values(state.privatePath.privateKeys),
  ]
}
