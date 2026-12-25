import { createPinia, setActivePinia } from 'pinia'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { locale, setLocale } from '../../../i18n'
import { useToastStore } from '../../../stores/toast'
import { announcePaused, resetMediaAnnouncements } from './mediaRoom'

const shown = () => useToastStore().toasts.map(toast => toast.text)

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  resetMediaAnnouncements()
})

const usual = locale.value
afterAll(() => { setLocale(usual) })

describe('the notice that this member does not send', () => {
  it('says why, once, and goes when the member sends again', () => {
    announcePaused('missing')
    announcePaused('missing')
    expect(shown()).toEqual([expect.stringMatching(/cannot hear or see you right now: someone who is no longer in this Talk could still listen/)])
    announcePaused(null)
    expect(shown()).toEqual([])
  })

  it('changes with the reason', () => {
    announcePaused('missing')
    announcePaused('silent')
    expect(shown()).toEqual([expect.stringMatching(/no sign of life for a long time/)])
    announcePaused('own-key')
    announcePaused('old-key')
    expect(shown()).toEqual([expect.stringMatching(/keys that protect this Talk have not been renewed/)])
  })

  it('says that I am apart from the others, and still why when that ends in another reason', () => {
    announcePaused('apart')
    expect(shown()).toEqual([expect.stringMatching(/cannot hear or see you right now, and you may not hear them either/)])
    announcePaused('missing')
    expect(shown()).toEqual([expect.stringMatching(/someone who is no longer in this Talk/)])
  })

  it('is not put up again after the member closed it', () => {
    announcePaused('silent')
    useToastStore().dismiss(useToastStore().toasts[0]?.id as number)
    announcePaused('silent')
    expect(shown()).toEqual([])
  })

  it('is not pushed out by other notices', () => {
    announcePaused('missing')
    for (let i = 0; i < 6; i++) useToastStore().info(`news ${i}`)
    expect(shown()).toEqual([expect.stringMatching(/cannot hear or see you/), 'news 3', 'news 4', 'news 5'])
  })

  it('ends with the call', () => {
    announcePaused('missing')
    resetMediaAnnouncements()
    expect(shown()).toEqual([])
  })

  it('speaks German with du', () => {
    setLocale('de')
    announcePaused('missing')
    expect(shown()[0]).toContain('Die anderen hören und sehen dich gerade nicht: Jemand, der nicht mehr in diesem Talk ist, könnte noch mithören.')
  })
})
