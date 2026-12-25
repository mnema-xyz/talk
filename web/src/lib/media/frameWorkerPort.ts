import { isFrameSource, type EpochKeys } from './frame'
import type { Line } from './frameWorkerLine'

export interface RememberedKey {
  epoch: number
  key: EpochKeys
  replace: boolean
  seq: number | null
  soft: boolean
}

/** What a port message may change on the worker that owns the call's keys. */
export interface LineActions {
  drop(): void
  /** The keys in use become those of a group that was left. */
  leave(): void
  remember(item: RememberedKey): void
  noteSeq(seq: number | null): boolean
}

function isEpochKeys(value: unknown): value is EpochKeys {
  return !!value && typeof value === 'object' && 'key' in value && !!value.key && 'signer' in value && !!value.signer
    && 'verifiers' in value && value.verifiers instanceof Map
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

type CallMessage = object & {
  type?: unknown
  epoch?: unknown
  key?: unknown
  seq?: unknown
  replace?: unknown
  soft?: unknown
  senderId?: unknown
  source?: unknown
}

function isCallMessage(data: unknown): data is CallMessage {
  return !!data && typeof data === 'object'
}

function messageType(data: CallMessage): unknown {
  return 'type' in data ? data.type : null
}

function optionalSeq(data: CallMessage): number | null {
  if (!('seq' in data)) return null
  return typeof data.seq === 'number' ? data.seq : null
}

function isKeyPayload(data: CallMessage): data is CallMessage & { epoch: number, key: EpochKeys } {
  if (messageType(data) !== 'key') return false
  if (!('epoch' in data) || !('key' in data)) return false
  return isEpoch(data.epoch) && isEpochKeys(data.key)
}

/** The key message of the call: applied once however many lines deliver it. */
function onKeyMessage(data: CallMessage, actions: LineActions): boolean {
  if (!isKeyPayload(data)) return false
  actions.remember({
    epoch: data.epoch,
    key: data.key,
    replace: 'replace' in data && data.replace === true,
    seq: optionalSeq(data),
    soft: 'soft' in data && data.soft === true,
  })
  return true
}

function onDrop(data: CallMessage, actions: LineActions): boolean {
  if (messageType(data) !== 'drop') return false
  actions.drop()
  return true
}

function onLeave(data: CallMessage, actions: LineActions): boolean {
  if (messageType(data) !== 'leave') return false
  // Every line delivers it. One that is late must not end the keys that came after it.
  if (actions.noteSeq(optionalSeq(data))) actions.leave()
  return true
}

function onSender(line: Line, data: CallMessage): boolean {
  if (line.direction !== 'recv' || messageType(data) !== 'sender') return false
  if (!('senderId' in data)) return false
  if (typeof data.senderId !== 'string' || !data.senderId) return false
  line.senderId = data.senderId
  // A reused receiver may now carry another source.
  line.source = 'source' in data && isFrameSource(data.source) ? data.source : null
  return true
}

/** What the call tells a line over its port: drop, leave, who publishes, or a key. */
export function onLineMessage(line: Line, data: unknown, actions: LineActions) {
  if (!isCallMessage(data)) return
  if (onDrop(data, actions)) return
  if (onLeave(data, actions)) return
  if (onSender(line, data)) return
  onKeyMessage(data, actions)
}
