import { describe, it, expect, beforeEach } from 'vitest'
import {
  browserGuestLocale,
  detectGuestLocale,
  guestI18nPlugin,
  guestLocale,
  setGuestFallbackTranslator,
  setGuestLocale,
  SUPPORTED_LOCALES,
  t
} from './guestI18n'

beforeEach(() => {
  setGuestFallbackTranslator(null)
  setGuestLocale('en')
})

describe('guestI18n', () => {
  it('detects English and defaults to German for other languages', () => {
    expect(detectGuestLocale('en-US')).toBe('en')
    expect(detectGuestLocale('EN')).toBe('en')
    expect(detectGuestLocale('de-DE')).toBe('de')
    expect(detectGuestLocale('fr-FR')).toBe('de')
    expect(detectGuestLocale(null)).toBe('de')
    expect(SUPPORTED_LOCALES).toContain(browserGuestLocale())
  })

  it('switches locale, updates documentElement.lang and ignores unknown locales', () => {
    setGuestLocale('de')
    expect(guestLocale.value).toBe('de')
    expect(document.documentElement.lang).toBe('de')
    const deEnter = t('guest.door.enterTalk')

    setGuestLocale('en')
    expect(guestLocale.value).toBe('en')
    expect(document.documentElement.lang).toBe('en')
    expect(t('guest.door.enterTalk')).toBe('Hop in')
    expect(deEnter).not.toBe('Hop in')

    setGuestLocale('xx')
    expect(guestLocale.value).toBe('en')
  })

  it('resolves plurals, placeholders, GuestMark alias and optional fallback', () => {
    expect(t('guest.chat.repliesCount', { count: 1 })).toBe('1 reply')
    expect(t('guest.chat.repliesCount', { count: 3 })).toBe('3 replies')
    expect(t('guest.door.chatSubtitle', { place: 'playtests' })).toContain('playtests')
    expect(t('guest.door.chatSubtitle')).toContain('{place}')
    expect(t('chat.guest')).toBe('Guest')
    expect(t('missing.key')).toBe('missing.key')

    setGuestFallbackTranslator(key => `fallback:${key}`)
    expect(t('legal.title')).toBe('fallback:legal.title')
  })

  it('installs global $t and $i18nLocale onto a Vue app', () => {
    const props: Record<string, unknown> = {}
    guestI18nPlugin.install({ config: { globalProperties: props } } as never)
    expect(props['$t']).toBe(t)
    expect(props['$i18nLocale']).toBe(guestLocale)
  })
})
