import {
  createCommit,
  createGroup,
  decode,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  mlsMessageDecoder,
  mlsMessageEncoder,
  wireformats,
  type MlsMessage,
  type WireformatName,
} from 'ts-mls'
import { mlsContext, newKeyPackage, suite } from './groupTree'

/** The MLS message in a handshake wire, or undefined for bytes that are none. */
export function decodeMls(wire: Uint8Array): MlsMessage | undefined {
  return decode(mlsMessageDecoder, wire)
}

export function encodeMls(message: MlsMessage): Uint8Array {
  return encode(mlsMessageEncoder, message)
}

/** The name a constants table gives a value ('add' for the proposal type 1), the value itself when it has none. */
export function nameOf(table: Readonly<Record<string, number>>, value: number): string {
  return Object.keys(table).find(name => table[name] === value) ?? String(value)
}

/** The name of a wire's format ('mls_welcome', 'mls_key_package', ...), undefined for bytes that are no MLS message. */
export function formatOf(wire: Uint8Array): WireformatName | undefined {
  const format = decodeMls(wire)?.wireformat
  return format === undefined ? undefined : nameOf(wireformats, format) as WireformatName
}

/** The welcome that `signerId`, founder of `groupId`, makes for the member behind the key package wire `joiner`. */
export async function welcomeFrom(signerId: string, groupId: Uint8Array, joiner: Uint8Array): Promise<Uint8Array> {
  const cs = await suite()
  const own = await newKeyPackage({ credentialType: defaultCredentialTypes.basic, identity: new TextEncoder().encode(signerId) }, cs)
  const context = mlsContext(cs)
  const state = await createGroup({ context, groupId, keyPackage: own.publicPackage, privateKeyPackage: own.privatePackage })
  const message = decodeMls(joiner)
  if (message?.wireformat !== wireformats.mls_key_package) throw new Error('expected a key package')
  const committed = await createCommit({
    context,
    state,
    extraProposals: [{ proposalType: defaultProposalTypes.add, add: { keyPackage: message.keyPackage } }],
    wireAsPublicMessage: true,
    ratchetTreeExtension: true,
  })
  if (!committed.welcome) throw new Error('expected a welcome')
  return encodeMls(committed.welcome)
}
