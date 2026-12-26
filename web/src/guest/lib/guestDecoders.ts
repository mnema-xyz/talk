// Lean runtime decoders for the /api/guest/* contract types (types/rest.ts).
// Keeps the 71 kB generated member decoder table out of the /j/{code} entry
// while validating every field the guest page consumes.
import type {
  GuestChallenge,
  GuestCheckAnswer,
  GuestMe,
  GuestPlace,
  GuestWaitAnswer,
  GuestchatAuthor,
  GuestchatFile,
  GuestchatMessage,
  GuestchatQuote,
  GuestchatReaction,
  GuestchatReactions
} from '../../types/rest'
import { isRecord } from '../../types/validation'

function fail(name: string): never {
  throw new Error(`invalid ${name}`)
}

function isScope(v: unknown): v is GuestPlace['scope'] {
  return v === 'talk' || v === 'chat' || v === 'post'
}

function isPlace(v: unknown): v is GuestPlace {
  return isRecord(v) && typeof v['name'] === 'string' && isScope(v['scope']) &&
    (v['title'] === undefined || typeof v['title'] === 'string')
}

function isAuthor(v: unknown): v is GuestchatAuthor {
  return isRecord(v) && typeof v['id'] === 'string' && typeof v['name'] === 'string' &&
    typeof v['is_guest'] === 'boolean' && typeof v['is_bot'] === 'boolean' &&
    (v['avatar_url'] === undefined || typeof v['avatar_url'] === 'string')
}

function isFile(v: unknown): v is GuestchatFile {
  return isRecord(v) && typeof v['id'] === 'string' && typeof v['name'] === 'string' &&
    typeof v['mime_type'] === 'string' && typeof v['size_bytes'] === 'number' && typeof v['url'] === 'string'
}

function isReaction(v: unknown): v is GuestchatReaction {
  return isRecord(v) && typeof v['emoji'] === 'string' && typeof v['count'] === 'number' &&
    v['count'] >= 1 && typeof v['mine'] === 'boolean'
}

function isQuote(v: unknown): v is GuestchatQuote {
  return isRecord(v) && typeof v['id'] === 'string' && typeof v['text'] === 'string' && isAuthor(v['author'])
}

export function decodeChallenge(v: unknown): GuestChallenge {
  if (!isRecord(v) || typeof v['challenge'] !== 'string' || typeof v['tasks'] !== 'number' || typeof v['bits'] !== 'number') {
    fail('guest.Challenge')
  }
  return v as GuestChallenge
}

export function decodeCheckAnswer(v: unknown): GuestCheckAnswer {
  if (!isRecord(v) || typeof v['valid'] !== 'boolean') fail('guest.CheckAnswer')
  if (v['place'] !== undefined && !isPlace(v['place'])) fail('guest.CheckAnswer.place')
  if (v['rules'] !== undefined && (!isRecord(v['rules']) || typeof v['rules']['version'] !== 'number' || typeof v['rules']['text'] !== 'string')) {
    fail('guest.CheckAnswer.rules')
  }
  return v as GuestCheckAnswer
}

function isMembership(v: unknown): v is GuestMe['membership'] {
  return v === 'none' || v === 'asked' || v === 'allowed'
}

export function decodeMe(v: unknown): GuestMe {
  if (
    !isRecord(v) || typeof v['id'] !== 'string' || typeof v['name'] !== 'string' ||
    !isPlace(v['place']) || typeof v['channel_id'] !== 'string' ||
    typeof v['can_write'] !== 'boolean' || typeof v['can_react'] !== 'boolean' ||
    typeof v['can_speak'] !== 'boolean' || typeof v['entered_at'] !== 'string' || typeof v['ends_at'] !== 'string' ||
    !isMembership(v['membership'])
  ) {
    fail('guest.Me')
  }
  return v as GuestMe
}

const WAIT_STATES: ReadonlySet<unknown> = new Set<GuestWaitAnswer['state']>(['waiting', 'no_answer', 'closed', 'full'])

function decodeWaitAnswer(v: Record<string, unknown>): GuestWaitAnswer {
  if (!WAIT_STATES.has(v['state']) || (v['wait'] !== undefined && typeof v['wait'] !== 'string')) fail('guest.WaitAnswer')
  return v as GuestWaitAnswer
}

/** The door answers with the visit, or with how it stands with the question when the link asks. */
export function decodeEntry(v: unknown): GuestMe | GuestWaitAnswer {
  return isRecord(v) && v['state'] !== undefined ? decodeWaitAnswer(v) : decodeMe(v)
}

export function decodeMessage(v: unknown): GuestchatMessage {
  if (
    !isRecord(v) || typeof v['id'] !== 'string' || !isAuthor(v['author']) ||
    typeof v['text'] !== 'string' || typeof v['created_at'] !== 'string' ||
    typeof v['is_edited'] !== 'boolean' || typeof v['for_you'] !== 'boolean' ||
    !Array.isArray(v['files']) || !v['files'].every(isFile) ||
    !Array.isArray(v['reactions']) || !v['reactions'].every(isReaction) ||
    (v['quote'] !== undefined && !isQuote(v['quote']))
  ) {
    fail('guestchat.Message')
  }
  return v as GuestchatMessage
}

export function decodeReactions(v: unknown): GuestchatReactions {
  if (!isRecord(v) || typeof v['message_id'] !== 'string' || !Array.isArray(v['reactions']) || !v['reactions'].every(isReaction)) {
    fail('guestchat.Reactions')
  }
  return v as GuestchatReactions
}

export function decodeGuestHealth(v: unknown): { communityName: string; communityIcon: string; guestsOpen: boolean } {
  if (!isRecord(v) || typeof v['status'] !== 'string') fail('server.Health')
  const name = typeof v['community_name'] === 'string' ? v['community_name'].trim() : ''
  const icon = typeof v['community_icon'] === 'string' ? v['community_icon'] : ''
  const features = Array.isArray(v['features']) ? v['features'] : []
  return { communityName: name, communityIcon: icon, guestsOpen: features.includes('guests') }
}
