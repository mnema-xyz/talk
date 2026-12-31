import type { Page } from '@playwright/test'
import { expectCallConnected, leaveAndClose } from './helpers'
import { test, expect } from './fixtures'
import { openPeople, waitUntilHeard, type Person } from './reload-helpers'

// WebKit on a Mac sometimes gives a page that was just reloaded a microphone that looks alive and delivers nothing but
// zeros. Here a page gets exactly such a capture once, in every browser; the next one it asks for is the real one.
//   E2E_ONLY="--project=chromium dead-microphone.spec.ts" e2e/run.sh

const LIMIT_S = 30
const NEXT_IS_DEAD = 'test_next_capture_is_dead'

const deadOnce = (flag: string) => {
  const devices = navigator.mediaDevices
  if (!devices) return
  const capture = devices.getUserMedia.bind(devices)
  devices.getUserMedia = async (constraints) => {
    if (localStorage.getItem(flag) === null) return capture(constraints)
    localStorage.removeItem(flag)
    const context = new AudioContext()
    const zeros = context.createConstantSource()
    zeros.offset.value = 0
    const line = context.createMediaStreamDestination()
    zeros.connect(line)
    zeros.start()
    return line.stream
  }
}

let people: Person[] = []
test.afterEach(() => leaveAndClose(people.map(p => p.context)))

const join = async (page: Page) => {
  await page.locator('[data-channel-type="voice"]', { hasText: 'Lounge' }).click()
  await expectCallConnected(page, 20_000)
}

test('a member whose microphone is dead after a reload is heard again without doing anything', async ({ browser }) => {
  test.setTimeout(180_000)
  const start = Date.now()
  people = await openPeople(browser, 2, () => start)
  const member = people[1]!
  await member.context.addInitScript(deadOnce, NEXT_IS_DEAD)
  for (const { page } of people) {
    await page.reload()
    await join(page)
  }
  expect((await waitUntilHeard(people, 1, LIMIT_S, Date.now())).seconds, 'before the reload').not.toBeNull()

  await member.page.evaluate(flag => localStorage.setItem(flag, '1'), NEXT_IS_DEAD)
  await member.page.reload()
  const { seconds, heard } = await waitUntilHeard(people, 1, LIMIT_S, Date.now())
  console.log(`[dead microphone] ${test.info().project.name}: heard after ${seconds} s ${JSON.stringify(heard)}`)
  expect(await member.page.evaluate(flag => localStorage.getItem(flag), NEXT_IS_DEAD), 'the dead capture was handed out').toBeNull()
  expect(seconds, `lines heard ${JSON.stringify(heard)}`).not.toBeNull()
})
