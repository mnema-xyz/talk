import { readServerMessage, type ServerBodies } from '../lib/media/lineMessages'
import { isIdentifier, isInteger } from './validation'

/** How a message of a Talk's media group arrives; n counts what this connection was sent since it came in (doc/talk-lead.md). */
export interface InTalk<Body> { channel_id: string; n: number; body: Body }

const MEDIA_GROUP_EVENTS: readonly (keyof ServerBodies)[] = ['media_room', 'media_refused', 'media_seat', 'media_lead', 'media_commit', 'media_proposal', 'media_beat', 'media_later']

export const MEDIA_GROUP_EVENT_CHECKS: readonly [string, (payload: Record<string, unknown>) => boolean][] = MEDIA_GROUP_EVENTS.map(type =>
  [type, payload => isIdentifier(payload['channel_id']) && isInteger(payload['n']) && readServerMessage(type, payload['body']) !== null])
