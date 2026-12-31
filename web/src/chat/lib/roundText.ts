// How a "Who's in?" is said: the line under its question and the sentence that
// says how it stands.
import type { ChatRound } from '../../types/rest'
import { startsIn, type RoundView } from './rounds'
import { dayLabel, timeShort } from '../../shared/lib/time'
import { locale, t } from '../../i18n'

/** "Today 21:00", in the reader's own time zone and language. */
export function roundTime(start: Date | string, now: Date): string {
  return `${dayLabel(start, locale.value, now)} ${timeShort(start, locale.value)}`
}

/** The parts of a line that are there, with a dot between them. */
export function dotted(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join(' · ')
}

/** Names as a sentence has them; beyond `max` the rest is a number. */
export function nameList(names: readonly string[], max: number): string {
  const rest = names.length - max
  const shown = rest > 0 ? [...names.slice(0, max), t('round.others', { count: rest })] : names
  return new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(shown)
}

function startSentence(round: ChatRound, now: number): string {
  const starts = startsIn(Date.parse(round.start_time), now)
  return typeof starts === 'string' ? t(`round.starts.${starts}`) : t(`round.starts.${starts.unit}`, { count: starts.count })
}

function counted(round: ChatRound): string {
  const inCount = round.in.length
  return inCount > round.needed ? t('round.countMore', { count: inCount }) : t('round.count', { in: inCount, needed: round.needed })
}

function overSentence(round: ChatRound): string {
  const count = round.in.length
  return count > round.needed ? t('round.overMore', { count }) : t('round.over', { count, needed: round.needed })
}

export interface Reader {
  /** Whether the reader asked it. */
  asked: boolean
  /** The name of who asked. */
  asker: string
  now: number
}

/** The sentence on the card. */
export function roundStatus(round: ChatRound, view: RoundView, reader: Reader): string {
  switch (view.phase) {
    case 'called_off': return reader.asked ? t('round.calledOffByMe') : t('round.calledOff', { name: reader.asker })
    case 'too_few': return t('round.tooFew', { in: round.in.length, needed: round.needed })
    case 'over': return overSentence(round)
    case 'unknown': return counted(round)
  }
  if (view.enough) return t('round.enough', { start: startSentence(round, reader.now) })
  // Close to the start it is up to who asked: go ahead with fewer, or call it off.
  if (reader.asked && view.soon) return round.in.length ? t('round.missing', { count: view.missing }) : t('round.nobody')
  return counted(round)
}
