import { afterEach, describe, expect, it, vi } from 'vitest'
import { beginDraftSession, clearAllDrafts } from './drafts'
import { lastChoice, rememberChoice } from './roundMemory'
import type { RoundChoice } from './rounds'

const choice: RoundChoice = { text: 'Among Us?', when: '19:30', needed: 4, talkId: null }
afterEach(() => { vi.restoreAllMocks() })

describe('the last "Who\'s in?" on this device', () => {
  it('belongs to the account that asked it', () => {
    rememberChoice('anna', choice)
    expect(lastChoice('anna')).toEqual(choice)
    expect(lastChoice('ben')).toBeNull()
    expect(lastChoice(undefined)).toBeNull()
  })

  it('goes with the drafts: at the sign-out, and when another account signs in', () => {
    rememberChoice('anna', choice)
    clearAllDrafts()
    expect(lastChoice('anna')).toBeNull()
    rememberChoice('anna', choice)
    rememberChoice('ben', choice)
    beginDraftSession('ben')
    expect(lastChoice('anna')).toBeNull()
    expect(lastChoice('ben')).toEqual(choice)
  })

  it('is none where storage is blocked or holds something else', () => {
    rememberChoice(undefined, choice)
    localStorage.setItem('mnema.round.v1:anna', '{')
    expect(lastChoice('anna')).toBeNull()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
    expect(() => rememberChoice('anna', choice)).not.toThrow()
  })
})
