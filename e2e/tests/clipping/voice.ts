import type { Page, Route } from '@playwright/test'
import { expect } from '../fixtures'
import type { Scene, SceneContext } from './scenes'

// Voice messages and their text. The server under the sweep has no recording of
// its own and no transcriber, so its answers are dressed up here: a voice file
// on the last message, the feature that offers its text, and what "Show text"
// would answer.

const FILE = '00000000-0000-4000-8000-000000000041'
const PEAKS = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 37) % 256)).toString('base64')
const VOICE = { voice_ms: 42_000, voice_peaks: PEAKS }
const TEXT = `Hey, I will be twenty minutes late, start without me. Donaudampfschifffahrtsgesellschaftskapitaen ${'https://example.com/a-very-long-address/'.repeat(3)}`

async function dress(page: Page, features: string[], after: string) {
  await page.route('**/api/health', async route => {
    const response = await route.fetch()
    const health = await response.json() as { features?: string[] }
    await route.fulfill({ response, json: { ...health, features: [...(health.features ?? []), ...features] } })
  })
  await page.route(/\/api\/channels\/[^/]+\/messages\?/, async route => {
    const response = await route.fetch()
    const messages = await response.json() as { content: string; attachments?: unknown[] }[]
    const spoken = messages.find(m => m.content === after)
    if (spoken) spoken.attachments = [{ id: FILE, url: `/api/media/${FILE}`, original_filename: 'voice-message.m4a', mime_type: 'audio/mp4', size_bytes: 180_000, is_deleted: false, ...VOICE }]
    await route.fulfill({ response, json: messages })
  })
  // The file cannot be had: the player's longest state.
  await page.route(`**/api/media/${FILE}`, (route: Route) => route.fulfill({ status: 500 }))
  await page.route(`**/api/media/${FILE}/voice-text`, (route: Route) => route.fulfill({ json: { state: 'done', text: TEXT } }))
}

const undress = async (s: SceneContext) => { await s.page.unrouteAll({ behavior: 'ignoreErrors' }) }

interface ChatSteps {
  openChat: (s: SceneContext) => Promise<void>
  messageMenu: (s: SceneContext, text: string) => Promise<void>
}

async function guestPage(s: SceneContext) {
  const me = {
    id: FILE, name: 'Max', membership: 'none', place: { scope: 'chat', name: s.world.chat.name }, channel_id: s.world.chat.id,
    can_write: true, can_react: true, can_speak: false, entered_at: '2026-12-25T10:00:00Z', ends_at: '2036-12-25T22:00:00Z'
  }
  const message = {
    id: FILE, author: { id: FILE, name: 'Anna', is_guest: false, is_bot: false }, text: '', created_at: '2026-12-25T10:00:00Z', is_edited: false, for_you: false, reactions: [],
    files: [{ id: FILE, name: 'voice-message.m4a', mime_type: 'audio/mp4', size_bytes: 180_000, url: `/api/media/${FILE}`, ...VOICE }]
  }
  await s.page.route('**/api/health', route => route.fulfill({ json: { status: 'ok', features: ['guests'] } }))
  await s.page.route('**/api/guest/me', route => route.fulfill({ json: me }))
  await s.page.route(/\/api\/guest\/messages/, route => route.fulfill({ json: [message] }))
  await s.page.route(`**/api/media/${FILE}`, route => route.fulfill({ status: 500 }))
  await s.page.goto('/j/clipping-sweep')
  // The door offers to go on with the visit that is still running.
  await s.page.getByTestId('guest-resume-continue').click()
  await expect(s.page.locator('[data-voice-message]')).toBeVisible()
}

export function voiceScenes({ openChat, messageMenu }: ChatSteps): Scene[] {
  const reachVoice = (features: string[]) => async (s: SceneContext) => {
    await dress(s.page, features, s.world.lastMessageText)
    await openChat(s)
    await expect(s.page.locator('[data-voice-message]')).toBeVisible()
  }
  return [
    {
      name: 'voice message with its text', smoke: true, leave: undress,
      reach: async (s) => {
        await reachVoice(['messages.voice_text'])(s)
        await s.page.locator('[data-voice-text-show]').click()
        await expect(s.page.locator('[data-voice-words]')).toBeVisible()
      },
    },
    {
      name: 'voice message that cannot be loaded', smoke: true, leave: undress,
      reach: async (s) => {
        await reachVoice(['messages.voice_text'])(s)
        await s.page.locator('[data-voice-play]').click()
        await expect(s.page.locator('[data-voice-retry]')).toBeVisible()
      },
    },
    {
      name: 'menu of a voice message without text', leave: undress,
      reach: async (s) => {
        await reachVoice([])(s)
        await messageMenu(s, s.world.lastMessageText)
        await expect(s.page.getByRole('menuitem', { name: s.t('voiceMessage.text.unavailable') })).toBeVisible()
      },
    },
    {
      name: 'guest page voice message', smoke: true, leave: undress,
      reach: async (s) => {
        await guestPage(s)
        await s.page.locator('[data-voice-play]').click()
        await expect(s.page.locator('[data-voice-retry]')).toBeVisible()
      },
    },
  ]
}
