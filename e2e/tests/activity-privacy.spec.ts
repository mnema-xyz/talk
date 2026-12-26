import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'
import { apiFetch, responseString, responseUserId } from './helpers'

// Who sees a member's time in Talks and number of messages: the community's
// switch, the member's own, and the Owner's look at hidden numbers, which
// tells the member. Two members and the Owner sit in separate browser
// contexts and never reload. Every UI string is German (the suite's locale).

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

const suffix = Date.now().toString(36)
const ANN = `actann${suffix}`
const BEN = `actben${suffix}`
const VIEWPORT = { width: 1400, height: 900 }

async function register(owner: Page, page: Page, username: string): Promise<string> {
  await page.goto('/')
  const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
  expect((await apiFetch(page, 'POST', '/api/auth/register', { username, password: `pw-${username}-x1`, invite_code: responseString(invite, 'code') })).status).toBe(201)
  await page.goto('/')
  return responseUserId(await apiFetch(page, 'GET', '/api/auth/me'))
}

const stats = (page: Page, username: string) => page.locator(`[data-member="${username}"]`).getByTestId('activity-stats')
const section = (page: Page) => page.getByRole('dialog').getByTestId('profile-activity-section')

async function openProfile(page: Page, username: string) {
  await page.locator(`[data-member="${username}"]`).click()
  await expect(page.getByRole('dialog').getByTestId('profile-presence')).toBeVisible()
}

async function closeDialog(page: Page) {
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

async function setHidden(page: Page, on: boolean) {
  await page.getByTestId('account-menu-button').click()
  await page.getByTestId('menu-settings').click()
  await page.getByTestId('settings-tab-privacy').click()
  const toggle = page.getByTestId('hide-activity')
  await expect(toggle).toHaveAttribute('aria-checked', on ? 'false' : 'true')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', on ? 'true' : 'false')
}

async function setCommunity(owner: Page, on: boolean) {
  await owner.goto('/admin/access')
  await owner.getByTestId('activity-enabled').setChecked(on)
  await owner.getByTestId('access-save').click()
  // Reset goes once the change is stored; Save is disabled already while it is on its way.
  await expect(owner.getByTestId('unsaved-reset')).toHaveCount(0)
}

test('the numbers of a member follow both switches, and a look at hidden ones tells the member', async ({ browser }) => {
  const contexts = await Promise.all(Array.from({ length: 3 }, () => browser.newContext({ viewport: VIEWPORT })))
  const [owner, ann, ben] = (await Promise.all(contexts.map(c => c.newPage()))) as [Page, Page, Page]
  let channel = ''
  try {
    await owner.goto('/')
    expect((await apiFetch(owner, 'POST', '/api/auth/login', { username: ADMIN_USER, password: ADMIN_PASSWORD })).status).toBe(200)
    channel = responseString(await apiFetch(owner, 'POST', '/api/admin/channels', { name: `akt-${suffix}`, type: 'text' }), 'id')
    await register(owner, ann, ANN)
    await register(owner, ben, BEN)
    for (const text of ['eins', 'zwei', 'drei']) expect((await apiFetch(ann, 'POST', `/api/channels/${channel}/messages`, { content: text })).status).toBe(201)
    await ben.goto('/')
    await expect(stats(ben, ANN)).toContainText('3')

    // Ann hides hers while Ben has her profile open: the list and the profile follow without a reload.
    await openProfile(ben, ANN)
    await expect(section(ben).getByTestId('activity-stats')).toContainText('3')
    await setHidden(ann, true)
    await expect(section(ben).getByTestId('activity-none')).toHaveText('Keine Angabe')
    await expect(section(ben).getByTestId('activity-look')).toHaveCount(0)
    await closeDialog(ben)
    await expect(stats(ben, ANN)).toHaveCount(0)
    await expect(stats(ben, BEN)).toBeVisible()
    await closeDialog(ann)
    await expect(stats(ann, ANN)).toContainText('3')

    // The Owner sees no numbers either, and may look on purpose after a warning. Ann is told, by the system.
    await owner.goto('/')
    await expect(stats(owner, ANN)).toHaveCount(0)
    await openProfile(owner, ANN)
    await expect(section(owner).getByTestId('activity-none')).toBeVisible()
    await expect(ann.getByTestId('system-notices-row')).toHaveCount(0)
    await section(owner).getByRole('button', { name: 'Statistik trotzdem abrufen' }).click()
    const warning = owner.getByRole('alertdialog')
    await expect(warning).toContainText(`erfährt ${ANN} es sofort`)
    await warning.getByRole('button', { name: 'Abrufen und mitteilen' }).click()
    await expect(section(owner).getByTestId('activity-stats')).toContainText('3')
    const row = ann.getByTestId('system-notices-row')
    await expect(row).toBeVisible()
    await expect(ann.getByTestId('system-notices-unread')).toHaveText('1')
    await row.click()
    await expect(ann.getByTestId('system-notice')).toHaveText(new RegExp(`^${ADMIN_USER} \\(Owner\\) hat gerade deine Statistik abgerufen, obwohl du sie ausgeblendet hast\\.`))
    await expect(ann.getByTestId('system-notices-owner-only')).toContainText('Gezeigt werden nur zwei Zahlen')
    await closeDialog(ann)
    await expect(row).toBeVisible()
    await expect(ann.getByTestId('system-notices-unread')).toHaveCount(0)
    await expect(ben.getByTestId('system-notices-row')).toHaveCount(0)

    // One look, not an unlock: the profile opened again has no numbers.
    await closeDialog(owner)
    await openProfile(owner, ANN)
    await expect(section(owner).getByTestId('activity-none')).toBeVisible()

    // A look while Ann is away: she finds it when she comes back, no event tells her.
    await ann.goto('about:blank')
    await section(owner).getByRole('button', { name: 'Statistik trotzdem abrufen' }).click()
    await owner.getByRole('alertdialog').getByRole('button', { name: 'Abrufen und mitteilen' }).click()
    await expect(section(owner).getByTestId('activity-stats')).toContainText('3')
    await closeDialog(owner)
    await ann.goto('/')
    await expect(ann.getByTestId('system-notices-unread')).toHaveText('1')
    await row.click()
    await expect(ann.getByTestId('system-notice')).toContainText('2-mal abgerufen')
    await closeDialog(ann)

    // Ben has no activity yet and hides nothing: he looks like Ann, to the Owner too.
    await openProfile(owner, BEN)
    await expect(section(owner).getByTestId('activity-none')).toHaveText('Keine Angabe')
    await expect(section(owner).getByTestId('activity-look')).toBeVisible()
    await closeDialog(owner)

    // The community switch takes every number away, one's own too, and gives the place back.
    await setCommunity(owner, false)
    await expect(ben.getByTestId('activity-stats')).toHaveCount(0)
    await expect(ann.getByTestId('activity-stats')).toHaveCount(0)
    await openProfile(ben, ANN)
    await expect(section(ben)).toHaveCount(0)
    await closeDialog(ben)

    // Both on again: what was counted meanwhile is there.
    await setCommunity(owner, true)
    await setHidden(ann, false)
    await expect(stats(ben, ANN)).toContainText('3')
  } finally {
    // A failed run must not leave the switch off for the specs after this one.
    const kept = (await apiFetch(owner, 'GET', '/api/admin/onboarding')).json as Record<string, unknown>
    await apiFetch(owner, 'PUT', '/api/admin/onboarding', {
      community_name: kept.community_name, welcome_text: kept.welcome_text, rules_text: kept.rules_text, start_channel_id: kept.start_channel_id, activity_stats_enabled: true
    })
    if (channel) await apiFetch(owner, 'DELETE', `/api/admin/channels/${channel}`)
    await Promise.all(contexts.map(c => c.close()))
  }
})
