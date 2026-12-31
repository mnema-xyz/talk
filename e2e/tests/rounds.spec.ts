import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'
import { apiFetch, observeFor, responseString, suiteMember } from './helpers'

// "Who's in?" between two members.
const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

const SUFFIX = Date.now().toString(36)

async function signIn(page: Page, username: string, password: string) {
  await page.goto('/')
  expect((await apiFetch(page, 'POST', '/api/auth/login', { username, password })).status).toBe(200)
}

async function joinCommunity(owner: Page, member: Page) {
  await member.goto('/')
  if (suiteMember.registered) return signIn(member, suiteMember.username, suiteMember.password)
  const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
  expect((await apiFetch(member, 'POST', '/api/auth/register', { username: suiteMember.username, password: suiteMember.password, invite_code: responseString(invite, 'code') })).status).toBe(201)
  suiteMember.registered = true
}

/** A member nobody else signs in as: a member asks three rounds in ten minutes, and the Owner's are spent by other specs. */
async function joinAsAsker(owner: Page, asker: Page) {
  await asker.goto('/')
  const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
  const username = `asker_${Date.now().toString(36)}`
  expect((await apiFetch(asker, 'POST', '/api/auth/register', { username, password: `${username}_password`, invite_code: responseString(invite, 'code') })).status).toBe(201)
}

const cardOf = (page: Page, question: string) => page.getByTestId('round').filter({ hasText: question })

/** Asks for now and two more people, whatever the form remembers from the last time. */
async function ask(page: Page, channel: string, question: string) {
  const composer = page.getByRole('textbox', { name: `Nachricht an #${channel}` })
  await composer.fill('/who')
  await expect(page.getByTestId('slash-suggestions')).toContainText('/whosin')
  await composer.press('Enter')
  const form = page.getByTestId('round-form')
  await form.getByLabel('Was habt ihr vor?').fill(question)
  await form.getByTestId('round-when-now').click()
  const need = form.getByTestId('round-need')
  while (!(await need.innerText()).includes('2')) await form.getByRole('button', { name: 'Eine Person weniger' }).click()
  await form.getByTestId('round-ask').click()
  await expect(form).toBeHidden()
}

test('who is in is asked, answered, dropped out of, gone ahead with, called off and deleted, live for both', async ({ browser }) => {
  const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 820 } })
  const memberCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
  const askerCtx = await browser.newContext({ viewport: { width: 1280, height: 820 } })
  const admin = await ownerCtx.newPage()
  const asker = await askerCtx.newPage()
  const member = await memberCtx.newPage()
  try {
    await signIn(admin, ADMIN_USER, ADMIN_PASSWORD)
    const name = `rounds-${SUFFIX}`
    const channelId = responseString(await apiFetch(admin, 'POST', '/api/admin/channels', { name, type: 'text' }), 'id')
    await joinCommunity(admin, member)
    await joinAsAsker(admin, asker)
    await member.goto(`/c/${channelId}`)
    await asker.goto(`/c/${channelId}`)

    // Asked for now, two more needed: the other member sees the card arrive.
    await ask(asker, name, 'Among Us?')
    const mine = cardOf(asker, 'Among Us?')
    const theirs = cardOf(member, 'Among Us?')
    await expect(theirs.getByTestId('round-status')).toHaveText('0 von 2 dabei')
    await expect(mine.getByTestId('round-status')).toHaveText('Bisher ist niemand dabei.')
    await expect(mine.getByTestId('round-go')).toHaveCount(0)

    // In, out again, in: who asked sees each without reloading.
    const answer = theirs.getByTestId('round-answer')
    await answer.click()
    await expect(answer).toHaveText('Doch nicht')
    await expect(mine.getByTestId('round-status')).toHaveText('Es fehlt noch 1. Trotzdem starten?')
    await answer.click()
    await expect(answer).toHaveText('Bin dabei')
    await expect(mine.getByTestId('round-status')).toHaveText('Bisher ist niemand dabei.')
    await answer.click()

    await mine.getByTestId('round-go').click()
    await expect(theirs.getByTestId('round-status')).toContainText('Ihr seid genug.')

    await mine.getByTestId('round-call-off').click()
    await asker.getByRole('alertdialog').getByRole('button', { name: 'Runde absagen' }).click()
    await expect(theirs.getByTestId('round-status')).toContainText('hat die Runde abgesagt.')
    await expect(theirs.getByRole('button')).toHaveCount(0)
    await expect(mine.getByTestId('round-status')).toHaveText('Du hast die Runde abgesagt.')

    // Deleting the message calls the round off, and says so before.
    await ask(asker, name, 'Schach?')
    await cardOf(member, 'Schach?').getByTestId('round-answer').click()
    await expect(cardOf(asker, 'Schach?').getByTestId('round-status')).toContainText('Es fehlt noch 1.')
    await asker.getByRole('article').filter({ has: cardOf(asker, 'Schach?') }).click({ button: 'right', position: { x: 4, y: 4 } })
    await asker.getByRole('menuitem', { name: 'Nachricht löschen' }).click()
    const confirm = asker.getByRole('alertdialog')
    await expect(confirm).toContainText('Damit ist die Runde abgesagt.')
    await expect(confirm).toContainText('bekommt normalerweise Bescheid')
    await confirm.getByRole('button', { name: 'Trotzdem löschen' }).click()
    await expect(cardOf(member, 'Schach?')).toHaveCount(0)

    // The notice about the round that took place leads to its card; the deleted one is no longer anywhere to go to.
    await member.getByTestId('open-nav').click()
    await member.getByTestId('system-notices-row').click()
    await expect(member.getByTestId('system-notice').first()).toContainText('findet nicht statt', { timeout: 30_000 })
    await member.getByTestId('system-notice-open').first().click()
    await expect(cardOf(member, 'Among Us?')).toBeInViewport()
  } finally {
    await ownerCtx.close()
    await askerCtx.close()
    await memberCtx.close()
  }
})

// The last yes puts "Talk beitreten" where "Bin dabei" was: the rest of a double
// click, a double tap or a second Enter must not join, and not take the yes back.
test('a second press right after the last yes does nothing, by mouse, touch and keyboard', async ({ browser }) => {
  const contexts = await Promise.all([{ width: 1280, height: 820 }, { width: 1280, height: 820 }, { width: 390, height: 844 }]
    .map((viewport, i) => browser.newContext({ viewport, hasTouch: i === 2 })))
  const [admin, asker, touch] = await Promise.all(contexts.map(c => c.newPage())) as [Page, Page, Page]
  try {
    await signIn(admin, ADMIN_USER, ADMIN_PASSWORD)
    const stamp = `${Date.now().toString(36)}-twice`
    const channel = responseString(await apiFetch(admin, 'POST', '/api/admin/channels', { name: stamp, type: 'text' }), 'id')
    const talk = responseString(await apiFetch(admin, 'POST', '/api/admin/channels', { name: `talk-${stamp}`, type: 'voice' }), 'id')
    await joinCommunity(admin, touch)
    await joinAsAsker(admin, asker)
    const ask = async (text: string) => {
      const res = await apiFetch(asker, 'POST', `/api/channels/${channel}/rounds`, { text, needed: 1, talk_id: talk, start_time: new Date(Date.now() + 3 * 3_600_000).toISOString() })
      expect(res.status).toBe(201)
    }
    const stillIn = async (page: Page, question: string) => {
      const card = cardOf(page, question)
      await expect(card.getByTestId('round-answer')).toHaveText('Doch nicht')
      await expect(card.getByTestId('round-join'), 'not joined').toBeVisible()
      // Long enough that a second press, had it counted, would show.
      await observeFor(page, 1500)
      await expect(card.getByTestId('round-answer')).toHaveText('Doch nicht')
      await expect(card.getByTestId('round-in-talk')).toHaveCount(0)
    }

    await ask('By mouse?')
    await admin.goto(`/c/${channel}`)
    const spot = async (page: Page, question: string) => {
      const button = cardOf(page, question).getByTestId('round-answer')
      await button.scrollIntoViewIfNeeded()
      const box = await button.boundingBox()
      return [box!.x + box!.width / 2, box!.y + box!.height / 2] as const
    }
    const [x, y] = await spot(admin, 'By mouse?')
    await admin.mouse.click(x, y)
    // The gap of a double click is the point here: real time passes between the two presses.
    await observeFor(admin, 150)
    await admin.mouse.click(x, y)
    await stillIn(admin, 'By mouse?')

    await ask('By finger?')
    await touch.goto(`/c/${channel}`)
    const [tx, ty] = await spot(touch, 'By finger?')
    await touch.touchscreen.tap(tx, ty)
    await observeFor(touch, 300)
    await touch.touchscreen.tap(tx, ty)
    await stillIn(touch, 'By finger?')

    await ask('By key?')
    await expect(cardOf(admin, 'By key?')).toBeVisible()
    await cardOf(admin, 'By key?').getByTestId('round-answer').focus()
    await admin.keyboard.press('Enter')
    await observeFor(admin, 150)
    await admin.keyboard.press('Enter')
    await stillIn(admin, 'By key?')
  } finally {
    await Promise.all(contexts.map(c => c.close()))
  }
})
