import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MemoryCaches } from '../../sw/cacheStorage.fixture'
import { noteDeviceAccount, readDeviceAccount } from './deviceAccount'

let storage: CacheStorage
beforeEach(() => {
  storage = new MemoryCaches().asStorage()
  vi.stubGlobal('caches', storage)
})
afterEach(() => vi.unstubAllGlobals())

it('keeps the last word when a sign-out and a sign-in follow each other at once', async () => {
  void noteDeviceAccount(() => ({ id: 'a', push: true }))
  void noteDeviceAccount(now => ({ id: null, push: now?.id === 'b' }))
  await noteDeviceAccount(now => now?.id === null ? { id: 'b', push: false } : null)
  expect(await readDeviceAccount(storage)).toEqual({ id: 'b', push: false })
})

it('leaves the note alone when there is nothing to change', async () => {
  await noteDeviceAccount(() => ({ id: 'a', push: true }))
  await noteDeviceAccount(() => null)
  expect(await readDeviceAccount(storage)).toEqual({ id: 'a', push: true })
})

it('takes a note it cannot read for none', async () => {
  expect(await readDeviceAccount(storage)).toBeNull()
  for (const text of ['no json', '7', 'null', '{"push":true}', '{"id":7}']) {
    await (await storage.open('mnema-device')).put('/device-account', new Response(text))
    expect(await readDeviceAccount(storage), text).toBeNull()
  }
})

it('never throws and never blocks the next change where the browser has no cache storage or it hangs', async () => {
  vi.stubGlobal('caches', undefined)
  await expect(noteDeviceAccount(() => ({ id: 'a', push: true }))).resolves.toBeUndefined()
  vi.useFakeTimers()
  try {
    vi.stubGlobal('caches', { open: () => new Promise(() => {}) })
    const hanging = noteDeviceAccount(() => ({ id: 'a', push: true }))
    await vi.advanceTimersByTimeAsync(6000)
    await hanging
  } finally {
    vi.useRealTimers()
  }
  vi.stubGlobal('caches', storage)
  await noteDeviceAccount(() => ({ id: 'b', push: true }))
  expect(await readDeviceAccount(storage)).toEqual({ id: 'b', push: true })
})
