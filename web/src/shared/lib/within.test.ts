import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { within } from './within'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('a wait with a limit', () => {
  it('gives the value that arrives in time and leaves no timer behind', async () => {
    expect(await within(Promise.resolve('here'), 1000, 'late')).toBe('here')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives the other value once the limit has passed', async () => {
    const wait = within(new Promise<string>(() => {}), 1000, 'late')
    await vi.advanceTimersByTimeAsync(1000)
    expect(await wait).toBe('late')
  })

  it('passes a failure on', async () => {
    await expect(within(Promise.reject(new Error('refused')), 1000, 'late')).rejects.toThrow('refused')
    expect(vi.getTimerCount()).toBe(0)
  })
})
