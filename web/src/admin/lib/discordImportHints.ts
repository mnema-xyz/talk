// The server sends every import note and skip as a code with raw params next
// to its English text. Known codes are translated here; an unknown code (a
// newer server) shows the server's text.
import type { DiscordimportHint } from '../../types/rest'
import { t } from '../../i18n'

export const IMPORT_NOTE_CODES = [
  'announcement_to_text', 'stage_to_talk', 'forum_to_text', 'topic_shortened',
  'slow_mode_capped', 'age_restriction_not_imported',
  'hidden_from_everyone', 'join_closed_to_everyone', 'roles_left_out',
  'write_closed_to_everyone', 'roles_read_only', 'rights_not_carried_over'
] as const
export const IMPORT_SKIP_CODES = ['channel_type_unsupported'] as const

// What Discord has a permission of its own for and what comes with another
// permission here; everything else in such a list is a permission key.
export const IMPORT_RIGHT_CODES = [
  'link_previews', 'read_history', 'voice_activity', 'change_name', 'slash_commands',
  'raise_hand', 'start_threads', 'write_in_threads', 'create_polls'
] as const

export function importRightNames(codes: readonly string[]): string {
  const own: readonly string[] = IMPORT_RIGHT_CODES
  return codes.map(code => t(own.includes(code) ? `discordImport.right.${code}` : `perm.${code}.name`)).join(', ')
}

type Kind = 'note' | 'skipped'

export function importHintText(kind: Kind, hint: DiscordimportHint | undefined, fallback: string): string {
  const known: readonly string[] = kind === 'note' ? IMPORT_NOTE_CODES : IMPORT_SKIP_CODES
  if (!hint || !known.includes(hint.code)) return fallback
  const params: Record<string, string | number> = {}
  for (const [k, v] of Object.entries(hint.params)) {
    if (typeof v === 'string' || typeof v === 'number') params[k] = v
    else if (Array.isArray(v)) params[k] = importRightNames(v.filter(x => typeof x === 'string'))
  }
  return t(`discordImport.${kind}.${hint.code}`, params)
}
