import type { Page } from '@playwright/test'
import { apiFetch, responseString } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

const suffix = Date.now().toString(36)

async function signIn(page: Page) {
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Benutzername').fill(ADMIN_USER)
  await dialog.getByLabel('Passwort').fill(ADMIN_PASSWORD)
  await dialog.getByRole('button', { name: 'Anmelden' }).click()
  await expect(dialog).toBeHidden()
}

async function openChannel(page: Page, name: string) {
  await page.goto('/')
  await signIn(page)
  const id = responseString(await apiFetch(page, 'POST', '/api/admin/channels', { name, type: 'text' }), 'id')
  await page.goto(`/c/${id}`)
  const composer = page.getByRole('textbox', { name: `Nachricht an #${name}` })
  await expect(composer).toBeVisible()
  return { id, composer }
}

// Drafts are written to the page's storage shortly after typing stops: wait until this text is there.
async function draftIsStored(page: Page, text: string) {
  await expect.poll(() => page.evaluate(
    (needle) => Object.keys(localStorage).some(key => key.startsWith('mnema.drafts.') && (localStorage.getItem(key) ?? '').includes(needle)),
    text
  )).toBe(true)
}

// The server says "expired" only for a session it still knows and that ended by age or inactivity (internal/auth,
// session_state_integration_test.go). A browser that lost the cookie sends no session at all, so there is no word to trust.
test('text typed when the browser lost its cookie does not stay: no word from the server, no draft kept', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  const page = await context.newPage()
  try {
    const name = `lost-${suffix}`
    const { id, composer } = await openChannel(page, name)
    await composer.fill('typed before the cookie was lost')
    await draftIsStored(page, 'typed before the cookie was lost')
    await context.clearCookies()
    await composer.press('Enter')
    await expect(page.getByRole('dialog').getByLabel('Benutzername')).toBeVisible()
    await signIn(page)
    await expect(page.getByRole('textbox', { name: `Nachricht an #${name}` })).toHaveValue('')
    expect(JSON.stringify((await apiFetch(page, 'GET', `/api/channels/${id}/messages`)).json)).not.toContain('typed before the cookie was lost')
  } finally {
    await context.close()
  }
})

test('a message waiting to be sent when the browser lost its cookie goes out once after the next sign-in', async ({ browser }) => {
  test.setTimeout(120_000)
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  const page = await context.newPage()
  try {
    const name = `waiting-${suffix}`
    const { composer } = await openChannel(page, name)
    const text = `written offline ${suffix}`
    await context.setOffline(true)
    await composer.fill(text)
    await composer.press('Enter')
    await expect(page.getByTestId('pending-message')).toContainText(text)
    await context.clearCookies()
    await context.setOffline(false)
    const login = page.getByRole('dialog').getByLabel('Benutzername')
    await expect(login).toBeVisible({ timeout: 45_000 })
    await page.reload()
    await expect(login).toBeVisible()
    await signIn(page)
    await expect(page.getByRole('textbox', { name: `Nachricht an #${name}` })).toBeVisible()
    // The try that met the refusal marks the message for 20 s, then the page sends it.
    await expect(page.getByTestId('pending-message')).toHaveCount(0, { timeout: 60_000 })
    await page.reload()
    await expect(page.getByText(text, { exact: true })).toHaveCount(1)
  } finally {
    await context.close()
  }
})

test('text typed under a session signed out elsewhere does not stay in the browser', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  const page = await context.newPage()
  try {
    const name = `revoked-${suffix}`
    const { composer } = await openChannel(page, name)
    await composer.fill('typed before the sign-out')
    await draftIsStored(page, 'typed before the sign-out')
    // Signed out from elsewhere (a copy of the cookie in another browser): the server revokes the session, this browser still holds its cookie.
    const elsewhere = await browser.newContext()
    try {
      await elsewhere.addCookies(await context.cookies())
      const other = await elsewhere.newPage()
      await other.goto('/')
      expect((await apiFetch(other, 'POST', '/api/auth/logout')).status).toBeLessThan(300)
    } finally {
      await elsewhere.close()
    }
    // The app may notice the remote sign-out by itself (its socket closes, the session check answers 401)
    // and already show the sign-in dialog; if the composer is still there, Enter is what finds it out.
    const login = page.getByRole('dialog').getByLabel('Benutzername')
    await expect(async () => {
      if (!(await login.isVisible())) await composer.press('Enter', { timeout: 2000 }).catch(() => undefined)
      await expect(login).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 15000 })
    await signIn(page)
    await expect(page.getByRole('textbox', { name: `Nachricht an #${name}` })).toHaveValue('')
  } finally {
    await context.close()
  }
})
