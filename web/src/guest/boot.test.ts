import { describe, it, expect, vi, beforeEach } from 'vitest'

const boot = vi.hoisted(() => {
  const app = {
    use: vi.fn<(p: unknown) => unknown>(),
    directive: vi.fn<(n: string, d: unknown) => unknown>(),
    mount: vi.fn<(s: string) => void>()
  }
  app.use.mockReturnValue(app)
  app.directive.mockReturnValue(app)
  return { app, createApp: vi.fn(() => app) }
})

vi.mock('vue', async importOriginal => ({ ...await importOriginal<typeof import('vue')>(), createApp: boot.createApp }))
vi.mock('../style.css', () => ({}))
vi.mock('./guest.css', () => ({}))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  document.body.innerHTML = '<div id="app"></div>'
})

describe('standalone guest entry (boot.ts)', () => {
  it('mounts GuestApp with guestI18nPlugin and tooltip without Pinia or App.vue', async () => {
    await import('./boot')
    expect(boot.createApp).toHaveBeenCalledOnce()
    expect(boot.app.use).toHaveBeenCalledTimes(1)
    expect(boot.app.directive).toHaveBeenCalledWith('tooltip', expect.anything())
    // Cut headings are read in full with it, by keyboard and by touch.
    expect(boot.app.directive).toHaveBeenCalledWith('fullText', expect.anything())
    expect(boot.app.mount).toHaveBeenCalledWith('#app')
  })
})
