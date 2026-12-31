// Lightweight i18n for the standalone guest entry (/j/{code}).
// Uses named imports from de.json and en.json so Vite/Rollup tree-shakes away
// the member app's translations (~600 kB raw) from the guest bundle.
import { shallowRef } from 'vue'
import type { App } from 'vue'
import { deGuest, enGuest } from 'virtual:guest-locales'

export type GuestLocale = 'de' | 'en'
export type GuestParams = Readonly<Record<string, string | number | boolean | null | undefined>>
export interface GuestMessageTree { readonly [key: string]: string | GuestMessageTree }
type NodeValue = string | GuestMessageTree

export const SUPPORTED_LOCALES: readonly GuestLocale[] = ['de', 'en']
const DEFAULT_LOCALE: GuestLocale = 'de'

const trees: Record<GuestLocale, GuestMessageTree> = {
  de: { guest: deGuest as GuestMessageTree },
  en: { guest: enGuest as GuestMessageTree }
}

export const guestLocale = shallowRef<GuestLocale>(DEFAULT_LOCALE)

export function detectGuestLocale(navLang: unknown): GuestLocale {
  return typeof navLang === 'string' && navLang.toLowerCase().startsWith('en') ? 'en' : 'de'
}

export function browserGuestLocale(): GuestLocale {
  return detectGuestLocale(typeof navigator !== 'undefined' ? navigator.language : '')
}

export function setGuestLocale(next: unknown): void {
  if (next !== 'de' && next !== 'en') return
  guestLocale.value = next
  if (typeof document !== 'undefined') document.documentElement.lang = next
}

function lookup(tree: GuestMessageTree, key: string): NodeValue | undefined {
  let node: NodeValue | undefined = tree
  for (const part of key.split('.')) {
    if (node == null || typeof node !== 'object') return undefined
    node = node[part]
  }
  return node
}

function interpolate(text: string, params: GuestParams | undefined): string {
  return text.replace(/\{(\w+)\}/g, (match, name: string) =>
    params && params[name] != null ? String(params[name]) : match
  )
}

function selectPlural(l: GuestLocale, count: number): string {
  try {
    return new Intl.PluralRules(l).select(count)
  } catch {
    return count === 1 ? 'one' : 'other' // i18n-ignore: CLDR plural category keys
  }
}

// What shared components (GuestMark, PasswordInput) call their texts, without the
// members' namespaces these keys belong to.
const SHARED_KEYS: Readonly<Record<string, string>> = {
  'chat.guest': 'guest.badge',
  'security.showPassword': 'guest.member.showPassword',
  'security.hidePassword': 'guest.member.hidePassword'
}

function resolve(l: GuestLocale, key: string, params: GuestParams | undefined): string | undefined {
  let val = lookup(trees[l], SHARED_KEYS[key] ?? key)
  if (val == null) return undefined
  if (typeof val === 'object') {
    const n = Number(params?.count)
    val = val[selectPlural(l, Number.isFinite(n) ? n : 0)] ?? val['other']
    if (typeof val !== 'string') return undefined
  }
  return interpolate(val, params)
}

/** Adds the words of a part of the page that is loaded later, before it is first shown. */
export function addGuestTexts(locale: GuestLocale, tree: GuestMessageTree): void {
  trees[locale] = { ...trees[locale], ...tree }
}

type FallbackTranslator = (key: string, params?: GuestParams) => string
let fallbackTranslator: FallbackTranslator | null = null

/** Registers an optional lazily loaded translator (used when LegalModal opens). */
export function setGuestFallbackTranslator(fn: FallbackTranslator | null): void {
  fallbackTranslator = fn
}

/** Translates a guest.* key, falling back to German, optional fallback, then key. */
export function t(key: string, params?: GuestParams): string {
  const current = guestLocale.value
  const hit = resolve(current, key, params) ?? resolve(DEFAULT_LOCALE, key, params)
  if (hit !== undefined) return hit
  return fallbackTranslator ? fallbackTranslator(key, params) : key
}

export const guestI18nPlugin = {
  install(app: App): void {
    app.config.globalProperties.$t = t
    app.config.globalProperties.$i18nLocale = guestLocale
  }
}
