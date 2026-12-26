// Which visit this tab is on. The memory goes with the tab: a visit that a closed tab left behind in the browser is not
// taken up without asking, and a reload of the open tab is.
const VISIT_KEY = 'mnema.guest.visit'
// What a call of the visit leaves (talk/lib/voiceSession.ts). Named here: the call's code is not loaded at the door.
const CALL_NOTE_KEY = 'mnema.voice.session'
const LAST_JOIN_KEY = 'mnema.voice.last-join'

/** Storage that is blocked keeps nothing, so the person is asked. */
function quietly<T>(run: () => T, otherwise: T): T {
  try {
    return run()
  } catch {
    return otherwise
  }
}

export const isThisTabsVisit = (id: string) => quietly(() => sessionStorage.getItem(VISIT_KEY) === id, false)

export function keepVisitInTab(id: string): void {
  quietly(() => sessionStorage.setItem(VISIT_KEY, id), undefined)
}

export function forgetVisit(): void {
  quietly(() => {
    sessionStorage.removeItem(VISIT_KEY)
    sessionStorage.removeItem(CALL_NOTE_KEY)
    localStorage.removeItem(LAST_JOIN_KEY)
  }, undefined)
}
