// Pure text, rules, avatar and time helpers for the guest page.
// Message rendering produces typed tokens rendered by Vue templates (never v-html).

export type GuestTextToken =
  | { kind: 'text'; value: string }
  | { kind: 'bold'; value: string }
  | { kind: 'italic'; value: string }
  | { kind: 'code'; value: string }
  | { kind: 'strike'; value: string }
  | { kind: 'link'; href: string; label: string }
  | { kind: 'emoji'; name: string; src: string }

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const TOKEN_RE = new RegExp(
  `(\`[^\`\\n]+\`|\\*\\*[^*\\n]+\\*\\*|~~[^~\\n]+~~|\\*[^*\\n]+\\*|<:([a-z0-9_]{2,32}):(${UUID_RE})>|https?:\\/\\/[^\\s<>()]+)`,
  'gi'
)

function cleanLinkUrl(raw: string): { href: string; trail: string } | null {
  const m = /^(.+?)([.,;:!?]+)?$/.exec(raw)
  const candidate = m?.[1] ?? raw
  const trail = m?.[2] ?? ''
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return { href: parsed.href, trail }
  } catch {
    return null
  }
}

function parseLinkTokens(raw: string): GuestTextToken[] {
  const link = cleanLinkUrl(raw)
  if (!link) return [{ kind: 'text', value: raw }]
  const label = raw.slice(0, raw.length - link.trail.length)
  return link.trail
    ? [{ kind: 'link', href: link.href, label }, { kind: 'text', value: link.trail }]
    : [{ kind: 'link', href: link.href, label }]
}

function parseMatchedToken(m: RegExpMatchArray): GuestTextToken[] {
  const raw = m[0]
  if (m[2] && m[3]) return [{ kind: 'emoji', name: `:${m[2]}:`, src: `/api/guest/emoji/${m[3]}` }]
  if (raw.startsWith('`')) return [{ kind: 'code', value: raw.slice(1, -1) }]
  if (raw.startsWith('**')) return [{ kind: 'bold', value: raw.slice(2, -2) }]
  if (raw.startsWith('~~')) return [{ kind: 'strike', value: raw.slice(2, -2) }]
  if (raw.startsWith('*')) return [{ kind: 'italic', value: raw.slice(1, -1) }]
  return parseLinkTokens(raw)
}

/** Tokenizes message text into safe render nodes without any HTML injection sink. */
export function tokenizeGuestText(text: string): GuestTextToken[] {
  const out: GuestTextToken[] = []
  let last = 0
  for (const m of text.matchAll(TOKEN_RE)) {
    const idx = m.index ?? 0
    if (idx > last) out.push({ kind: 'text', value: text.slice(last, idx) })
    out.push(...parseMatchedToken(m))
    last = idx + m[0].length
  }
  if (last < text.length) out.push({ kind: 'text', value: text.slice(last) })
  return out
}

/** Splits the community rules markdown/plain text into clean numbered items. */
export function parseRuleItems(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim().replace(/^(?:\d+[.)]|[-*•])\s+/, ''))
    .filter(Boolean)
}

/** Up to two initials for an avatar circle. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  if (words.length === 1) return [...words[0]!][0]?.toUpperCase() ?? '?'
  const first = [...words[0]!][0] ?? ''
  const second = [...words[1]!][0] ?? ''
  return `${first}${second}`.toUpperCase()
}

/** Stable palette index (0..3) derived from a member's id so colors stay consistent. */
export function memberToneIndex(id: string): number {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return hash % 4
}

/** Formats elapsed seconds as MM:SS or H:MM:SS for the Talk header timer. */
export function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const h = Math.floor(safe / 3600)
  const m = Math.floor((safe % 3600) / 60)
  const s = safe % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/** Formats a message timestamp in the guest's active locale. */
export function formatGuestTimestamp(iso: string, locale: 'de' | 'en', now = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(date)
  }
  const daysAgo = (new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000
  return new Intl.DateTimeFormat(locale, Math.round(daysAgo) < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'short' }).format(date)
}

/** Creates a random UUID v4 for message send nonces. */
export function createNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** True when a file's MIME type can be shown inline as an image. */
export function isImageMime(mime: string): boolean {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/gif'
}
