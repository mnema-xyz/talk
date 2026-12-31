import { expect } from '../fixtures'
import { apiFetch, responseUserId } from '../helpers'
import { leave as leaveRecorder, withVoice } from './recorder'
import { messageMenu, openChat, type Scene, type SceneContext } from './scenes'
import { ROUND_TEXT } from './seed'

// "Who's in?": the cards in the chat, the form, and what stands in front of
// them. Only on a server that serves it (messages.rounds).

const openCard = async (s: SceneContext, text: string) => {
  await openChat(s)
  const card = s.page.getByTestId('round').filter({ hasText: text }).last()
  await card.scrollIntoViewIfNeeded()
  await expect(card).toBeVisible()
  return card
}

/** On a phone the form is a row of the "+" menu, elsewhere a button of its own. */
async function openForm(s: SceneContext) {
  await openChat(s)
  if (s.compact) {
    await s.page.getByTestId('composer-plus').click()
    await s.page.getByRole('menuitem', { name: s.t('round.title'), exact: true }).click()
  } else await s.page.getByTestId('round-button').click()
  await expect(s.page.getByTestId('round-form')).toBeVisible()
}

const scenes: Omit<Scene, 'needs'>[] = [
  { name: 'who is in: the card of who asked', smoke: true, reach: async (s) => { await openCard(s, ROUND_TEXT) } },
  { name: 'who is in: enough people', reach: async (s) => { await openCard(s, 'Enough people are in') } },
  { name: 'who is in: called off', reach: async (s) => { await openCard(s, 'Called off') } },
  { name: 'who is in: the form', smoke: true, reach: openForm },
  {
    name: 'who is in: the form with another time and a problem',
    reach: async (s) => {
      await openForm(s)
      await s.page.getByTestId('round-when-other').click()
      await s.page.getByTestId('round-time').fill('2020-01-01T10:00')
      await s.page.getByTestId('round-ask').click()
      await expect(s.page.getByTestId('round-problem')).toBeVisible()
    },
  },
  {
    // On a phone with the seconds to undo above the field, elsewhere the two buttons side by side.
    name: 'who is in: the composer with the microphone', smoke: true,
    reach: async (s) => {
      await withVoice(s.page)
      const user = responseUserId(await apiFetch(s.page, 'GET', '/api/auth/me'))
      await s.page.evaluate(key => localStorage.setItem(key, JSON.stringify({ text: 'Who plays the long one tonight, until nobody can any more?', when: 'evening', needed: 12, talkId: null })), `mnema.round.v1:${user}`)
      await openChat(s)
      if (s.compact) {
        await s.page.getByTestId('composer-plus').click()
        await s.page.getByTestId('round-ask-again').click()
        await expect(s.page.getByTestId('round-undo')).toBeVisible()
      }
      await expect(s.page.locator('[data-voice-record]')).toBeVisible()
    },
    leave: async (s) => {
      await s.page.getByTestId('round-undo').click({ timeout: 1_000 }).catch(() => undefined)
      await leaveRecorder(s)
    },
  },
  {
    name: 'who is in: deleting the message',
    reach: async (s) => {
      await openCard(s, ROUND_TEXT)
      await messageMenu(s, ROUND_TEXT, 'bottom-right')
      await s.page.getByRole('menuitem', { name: s.t('chat.delete') }).first().click()
      await expect(s.page.getByTestId('confirm-alternative')).toBeVisible()
    },
  },
]

export const roundScenes = (): Scene[] => scenes.map(scene => ({ ...scene, needs: world => world.rounds }))
