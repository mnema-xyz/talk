import type { Page } from '@playwright/test'
import { expect } from '../fixtures'
import type { Scene, SceneContext } from './scenes'

// The voice recorder in every state it shows. The server of the sweep does not
// list voice messages yet, so these scenes add the name to its answer; nothing
// is ever sent.

const HEALTH = '**/api/health'

export async function withVoice(page: Page) {
  await page.route(HEALTH, async route => {
    const response = await route.fetch()
    const health = await response.json() as { features?: string[] }
    await route.fulfill({ response, json: { ...health, features: [...(health.features ?? []), 'messages.voice'] } })
  })
}

async function record(page: Page, composer = page.getByTestId('chat-composer')) {
  const microphone = composer.locator('[data-voice-record]')
  await expect(microphone).toBeVisible()
  // The button takes no press while it is brand new (a double click on "send"), so the press is repeated until it counts.
  await expect(async () => {
    await microphone.click({ timeout: 1_000 })
    await expect(composer.locator('[data-voice-recording]')).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 10_000 })
}

/** Makes the clock of the recording say that it runs for this much longer. */
const later = (page: Page, ms: number) => page.evaluate(by => {
  const now = performance.now.bind(performance)
  performance.now = () => now() + by
}, ms)

async function stop(page: Page) {
  // The tap that started it does not end it.
  await page.waitForFunction(() => document.querySelector('[data-voice-time]')?.textContent !== '0:00')
  await page.locator('[data-voice-stop]').click()
  await expect(page.locator('[data-voice-preview]')).toBeVisible()
}

export async function leave({ page }: SceneContext) {
  await page.locator('[data-voice-discard]').click({ timeout: 1_000 }).catch(() => undefined)
  await page.unroute(HEALTH)
}

/** `openChat` and `openThread` come from the table these scenes are part of. */
export function recorderScenes(openChat: (s: SceneContext) => Promise<void>, openThread: (s: SceneContext) => Promise<void>): Scene[] {
  const scene = (name: string, reach: Scene['reach'], smoke = false): Scene => ({
    name: `voice recorder: ${name}`, smoke, leave, reach: async s => { await withVoice(s.page); await reach(s) }
  })
  return [
    scene('the microphone in the composer', async s => { await openChat(s); await expect(s.page.locator('[data-voice-record]')).toBeVisible() }),
    scene('recording, the end in sight', async s => {
      await openChat(s)
      await record(s.page)
      await later(s.page, 278_000)
      await expect(s.page.locator('[data-voice-warning]')).toBeVisible()
    }, true),
    scene('preview', async s => { await openChat(s); await record(s.page); await stop(s.page) }, true),
    scene('preview in a thread', async s => {
      await openThread(s)
      await record(s.page, s.page.locator('aside').filter({ has: s.page.getByTestId('thread-close') }))
      await stop(s.page)
    }),
    scene('microphone blocked', async s => {
      await openChat(s)
      await s.page.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('', 'NotAllowedError')) })
      await expect(async () => {
        await s.page.locator('[data-voice-record]').click({ timeout: 1_000 })
        await expect(s.page.locator('[data-voice-problem]')).toBeVisible({ timeout: 1_000 })
      }).toPass({ timeout: 10_000 })
    })
  ]
}
