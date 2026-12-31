import { test, expect } from './fixtures'
import { apiFetch, observeFor, responseString } from './helpers'
import { tell, watchField } from './typed-probe'

const USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''

for (let i = 0; i < 40; i++) {
  test(`typed into a page that has just opened ${i}`, async ({ page, browser }) => {
    if (process.env.PROBE_LOG === '1') await watchField(page)
    const other = await (await browser.newContext()).newPage()
    await other.goto('/')
    await page.goto('/')
    expect((await apiFetch(page, 'POST', '/api/auth/login', { username: USER, password: PASSWORD })).status).toBe(200)
    await page.goto('/')
    const name = `typed-${Date.now().toString(36)}`
    const channel = await apiFetch(page, 'POST', '/api/admin/channels', { name, type: 'text' })
    await page.goto(`/c/${responseString(channel, 'id')}`)
    const field = page.getByRole('textbox', { name: `Nachricht an #${name}` })
    await field.fill('@Teamm')
    await observeFor(page, 400)
    await tell(page, await field.inputValue(), `alone ${i}`)
    await other.context().close()
  })
}
