import { decode, encode, mlsMessageDecoder, mlsMessageEncoder, type MlsMessage } from 'ts-mls'

/** The MLS message in a handshake wire, or undefined for bytes that are none. */
export function decodeMls(wire: Uint8Array): MlsMessage | undefined {
  return decode(mlsMessageDecoder, wire)
}

export function encodeMls(message: MlsMessage): Uint8Array {
  return encode(mlsMessageEncoder, message)
}
