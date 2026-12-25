/** How an MLS key package begins in base64: version 1 (00 01), kind 5 (00 05), and the 00 of the package's own version. */
const KEY_PACKAGE = 'AAEABQ'
const isKeyPackage = (wire: string) => wire.startsWith(KEY_PACKAGE)

/**
 * Keeps a handshake until the join is sent. A call that waits longer for its join (a microphone question nobody
 * answered yet) makes a new key package and wipes the keys of the one before. Only the newest is worth sending: the
 * others would answer the first they get, and nobody can open that answer any more.
 */
export function holdWire(held: string[], wire: string) {
  const spent = isKeyPackage(wire) ? held.findIndex(isKeyPackage) : -1
  if (spent >= 0) held.splice(spent, 1)
  held.push(wire)
}
