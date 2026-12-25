import { afterEach, expect, it } from 'vitest'
import { DEFAULT_TIMING } from './bounds'
import { mediaTiming, resolveTiming } from './lifetime'

const page = globalThis as { __MNEMA_MEDIA_TIMING__?: unknown }
afterEach(() => { delete page.__MNEMA_MEDIA_TIMING__ })

it('the lifetimes are the constants unless a test sets values that make sense', () => {
  expect(mediaTiming()).toBe(DEFAULT_TIMING)
  page.__MNEMA_MEDIA_TIMING__ = { rotateMs: 50, rotateJitterMs: Number.NaN, maintenanceMs: '5' }
  expect(mediaTiming()).toEqual({ ...DEFAULT_TIMING, rotateMs: 50 })
  page.__MNEMA_MEDIA_TIMING__ = { rotateMs: -1 }
  expect(mediaTiming()).toEqual(DEFAULT_TIMING)
})

it('a release build does not let the page change them', () => {
  expect(resolveTiming(false, { rotateMs: 1 })).toBe(DEFAULT_TIMING)
  expect(resolveTiming(true, undefined)).toBe(DEFAULT_TIMING)
})
