/* global process */
// Captures the README (1x) and website (2x + clips) screenshots from a seeded
// throwaway instance. Usage: see scripts/screenshots/run.sh.
//   SHOTS_SCALE=2              deviceScaleFactor for desktop shots (default 1)
//   SHOTS_OUT=/path/to/dir     PNG destination (default doc/images)
//   SHOTS_CLIPS_OUT=/path      MP4/WebM destination (only when recording clips)
//   SHOTS_ONLY="..."           targets (default: README set; presets: website, clips, all)
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Playwright comes from e2e/ (one install, one pinned version).
const { chromium } = createRequire(new URL('../../e2e/package.json', import.meta.url))('@playwright/test')
import { BASE, ADMIN_USER, ADMIN_PASSWORD, MEMBER_PASSWORD, api, login } from './seed.mjs'

const OUT = process.env.SHOTS_OUT || new URL('../../doc/images/', import.meta.url).pathname
const CLIPS_OUT = process.env.SHOTS_CLIPS_OUT || ''
const SCALE = Number(process.env.SHOTS_SCALE || 1)
mkdirSync(OUT, { recursive: true })
if (CLIPS_OUT) mkdirSync(CLIPS_OUT, { recursive: true })

const README_SET = [
  'chat', 'thread', 'unread', 'roles', 'webhooks', 'pins', 'poll',
  'emoji-picker', 'two-factor', 'phone', 'talk', 'safety-code', 'operations',
]
const WEBSITE_SET = [
  'chat', 'talk', 'forum', 'event', 'roles', 'stage', 'talk-voice', 'thread',
  'view-as', 'webhooks', 'wiki-history', 'phone', 'pins',
  'phone-talk', 'phone-chat', 'phone-forum', 'guest-link', 'guest-door',
]
const CLIPS_SET = [
  'clip-message-arrives', 'clip-share-layers', 'clip-stage-hand', 'clip-talk-speaking',
]

const rawArgs = process.argv.slice(2)
const expanded = rawArgs.flatMap((a) => {
  if (a === 'readme') return README_SET
  if (a === 'website') return WEBSITE_SET
  if (a === 'clips') return CLIPS_SET
  if (a === 'all') return [...new Set([...README_SET, ...WEBSITE_SET, ...CLIPS_SET])]
  return [a]
})
const selected = expanded.length ? new Set(expanded) : new Set(README_SET)
const wanted = (name) => selected.has(name)

const size = { width: 1440, height: 900 }
const phoneSize = { width: 390, height: 844 }

// A generic "screen" to share: an editor window with a moving cursor and chart.
// No real content; every layer of the share has something to encode.
function fakeScreen() {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const W = 1920, H = 1080
    const canvas = document.createElement('canvas')
    canvas.width = W; canvas.height = H
    const ctx = canvas.getContext('2d')
    let n = 0
    const lines = [
      ['#c586c0', 'pub fn', ' flush_lights(pass: &mut Pass, lights: &[Light]) {'],
      ['#6a9955', '    // One uniform block per batch, not per light.', ''],
      ['#c586c0', '    for', ' batch in lights.chunks(MAX_LIGHTS_PER_PASS) {'],
      ['#9cdcfe', '        pass', '.set_uniforms(&LightBlock::from(batch));'],
      ['#9cdcfe', '        pass', '.draw_indexed(0..quad.index_count, 0, 0..1);'],
      ['#d4d4d4', '    }', ''],
      ['#d4d4d4', '}', ''],
    ]
    const draw = () => {
      ctx.fillStyle = '#1e1e1e'; ctx.fillRect(0, 0, W, H)
      ctx.fillStyle = '#252526'; ctx.fillRect(0, 0, 360, H)
      ctx.fillStyle = '#333'; ctx.fillRect(0, 0, W, 56)
      ctx.fillStyle = '#d4d4d4'; ctx.font = '26px monospace'
      ctx.fillText('render/lights.rs', 380, 38)
      ;['emberfall/', '  assets/', '  render/', '    lights.rs', '    pass.rs', '    batch.rs', '  game/', 'tools/'].forEach((t, i) => {
        ctx.fillStyle = i === 3 ? '#fff' : '#9aa0a0'; ctx.fillText(t, 28, 110 + i * 44)
      })
      ctx.font = '34px monospace'
      lines.forEach(([color, a, b], i) => {
        ctx.fillStyle = '#6b6b6b'; ctx.fillText(String(i + 38), 390, 130 + i * 52)
        ctx.fillStyle = color; ctx.fillText(a, 460, 130 + i * 52)
        ctx.fillStyle = '#d4d4d4'; ctx.fillText(b, 460 + ctx.measureText(a).width, 130 + i * 52)
      })
      if (Math.floor(n / 15) % 2 === 0) { ctx.fillStyle = '#fff'; ctx.fillRect(460 + 20 * 20, 130 + 8 * 52 - 30, 3, 40) }
      // build pipeline panel with a moving graph
      ctx.fillStyle = '#181818'; ctx.fillRect(380, 640, W - 420, 400)
      ctx.fillStyle = '#2da771'; ctx.font = '30px monospace'; ctx.fillText('test render::lights  ... ok  (41 passed)  3.2s', 410, 695)
      ctx.strokeStyle = '#2da771'; ctx.lineWidth = 4; ctx.beginPath()
      for (let x = 0; x < 1400; x += 8) {
        const y = 900 + Math.sin((x + n * 6) / 70) * 60 + Math.sin((x + n * 3) / 23) * 20
        x === 0 ? ctx.moveTo(410 + x, y) : ctx.lineTo(410 + x, y)
      }
      ctx.stroke()
      n++
    }
    draw(); setInterval(draw, 66)
    return canvas.captureStream(30)
  }
}

// Controllable speaking detector so only the chosen member triggers the
// speaking ring (silent members report zero energy without muting their tile).
// Audio stays muted in the headless browser (--mute-audio).
function fakeMicInit(initiallySpeaking) {
  window.__speaking = Boolean(initiallySpeaking)
  window.__setSpeaking = (on) => { window.__speaking = Boolean(on) }
  const origByte = AnalyserNode.prototype.getByteTimeDomainData
  AnalyserNode.prototype.getByteTimeDomainData = function (buf) {
    origByte.call(this, buf)
    if (window.__speaking) {
      for (let i = 0; i < buf.length; i++) buf[i] = i % 2 === 0 ? 176 : 80
    } else {
      buf.fill(128)
    }
  }
  const origFloat = AnalyserNode.prototype.getFloatTimeDomainData
  AnalyserNode.prototype.getFloatTimeDomainData = function (buf) {
    origFloat.call(this, buf)
    if (window.__speaking) {
      for (let i = 0; i < buf.length; i++) buf[i] = i % 2 === 0 ? 0.4 : -0.4
    } else {
      buf.fill(0)
    }
  }
}

// Park pointer on a neutral edge so no hover chrome or tooltip appears.
const parkPointer = async (page) => {
  await page.mouse.move(1439, 899)
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
  await page.waitForTimeout(200)
}

const shot = async (page, name, outDir = OUT, { keepFocus = false } = {}) => {
  await page.mouse.move(1439, 899)
  if (!keepFocus) {
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
  }
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${outDir}/${name}.png` })
  console.log('captured', name)
}

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--force-webrtc-ip-handling-policy=default_public_and_private_interfaces',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
  ],
})

const newContext = async (opts = {}) => {
  const {
    init,
    initArg,
    scale = SCALE,
    viewport = size,
    isMobile = false,
    hasTouch = false,
    colorScheme = 'dark',
    timezoneId,
    recordVideo,
  } = opts
  const ctx = await browser.newContext({
    locale: 'en-US',
    viewport,
    deviceScaleFactor: scale,
    isMobile,
    hasTouch,
    colorScheme,
    permissions: ['microphone'],
    serviceWorkers: 'block',
    ...(timezoneId ? { timezoneId } : {}),
    ...(recordVideo ? { recordVideo } : {}),
  })
  await closeWelcomeFlow(ctx)
  if (init) {
    if (initArg !== undefined) await ctx.addInitScript(init, initArg)
    else await ctx.addInitScript(init)
  }
  return ctx
}

const newPage = async (init, opts = {}) => (await newContext({ init, ...opts })).newPage()

// The first sign-in of every demo account would open the welcome flow and the
// first-run tips over the picture; answer the state request as if both were done.
async function closeWelcomeFlow(ctx) {
  await ctx.route('**/api/onboarding', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    const state = await response.json().catch(() => null)
    if (!state || typeof state !== 'object') return route.fulfill({ response })
    return route.fulfill({ response, json: { ...state, welcome_done: true, dismissed_tips: ['search', 'mention', 'talk', 'notif-hint'] } })
  })
}

async function dismissTalkNoticeBanner(page) {
  const banner = page.getByTestId('talk-notice-join-banner')
  const btn = banner.getByRole('button', { name: /Got it/i })
  if (await btn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await btn.click()
    await banner.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(250)
  }
}

async function leaveTalk(page) {
  const btn = page.getByRole('button', { name: /^Leave/i }).first()
  if (await btn.isVisible({ timeout: 1000 }).catch(() => false)) {
    await btn.click().catch(() => {})
    await btn.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(300)
  }
}

// Scrolls the message list so its top edge is cleanly above a full message row
// (no clipped avatar or line at the top edge). If matchText is given, aligns
// that specific message row to the top.
async function alignMessageList(page, matchText = '') {
  await page.waitForSelector('[data-msg-id]')
  await page.evaluate((needle) => {
    const first = document.querySelector('[data-msg-id]')
    let list = first.parentElement
    while (list && !/(auto|scroll)/.test(getComputedStyle(list).overflowY)) list = list.parentElement
    const top = list.getBoundingClientRect().top
    const rows = [...list.querySelectorAll('[data-msg-id]')]
    const row = (needle ? rows.find((r) => (r.textContent || '').includes(needle)) : null)
      || rows.find((r) => r.getBoundingClientRect().top >= top + 4)
      || rows[0]
    const delta = row.getBoundingClientRect().top - top - 12
    const missing = list.scrollTop + delta - (list.scrollHeight - list.clientHeight)
    if (missing > 0) list.style.paddingBottom = `${parseFloat(getComputedStyle(list).paddingBottom) + missing}px`
    list.scrollTop += delta
  }, matchText)
  await page.waitForTimeout(300)
}

async function collapseCategory(page, name) {
  const btn = page.locator('[data-category-toggle]', { hasText: new RegExp(name, 'i') }).first()
  await btn.waitFor({ timeout: 5000 }).catch(() => {})
  if (await btn.count()) {
    const expanded = await btn.getAttribute('aria-expanded')
    if (expanded !== 'false') {
      await btn.click()
      await page.waitForTimeout(250)
    }
  }
}

const channel = (page, type, text) => page.locator(`[data-channel-type="${type}"]`, { hasText: text }).first()

// Wait until a remote screen share video element actually has decoded frames.
async function waitForShareVideo(page) {
  await page.waitForFunction(() => {
    const videos = [...document.querySelectorAll('video')]
    return videos.some((v) => v.readyState >= 2 && v.videoWidth > 100 && v.videoHeight > 100)
  }, { timeout: 30000 })
}

// Encode a recorded WebM clip from Playwright into clean MP4 (H.264) and WebM
// (VP9), with no audio track, trimmed to [trimStart, trimStart + duration].
function encodeClip(rawWebm, name, trimStartSec, durationSec) {
  if (!CLIPS_OUT) return
  const mp4 = join(CLIPS_OUT, `${name}.mp4`)
  const webm = join(CLIPS_OUT, `${name}.webm`)
  const common = ['-y', '-ss', trimStartSec.toFixed(3), '-i', rawWebm, '-t', durationSec.toFixed(3), '-an', '-r', '25', '-vf', 'scale=1440:900']
  execFileSync('ffmpeg', [
    ...common,
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    mp4,
  ], { stdio: 'ignore' })
  execFileSync('ffmpeg', [
    ...common,
    '-c:v', 'libvpx-vp9', '-crf', '34', '-b:v', '0', '-deadline', 'good', '-cpu-used', '2', '-pix_fmt', 'yuv420p',
    webm,
  ], { stdio: 'ignore' })
  console.log('encoded clip', name)
}

// Members who are online while the pictures are taken (the member list shows them).
async function keepOnline(names) {
  const pages = []
  for (const name of names) {
    const page = await newPage(undefined, { scale: 1 })
    await login(page, name, MEMBER_PASSWORD)
    await page.goto(BASE + '/')
    await page.getByTestId('account-menu-button').waitFor()
    pages.push(page)
  }
  return pages
}
const online = await keepOnline(['theo', 'priya', 'ines', 'kai'])

// 1. Chat: #dev-log with Markdown, a code block, a thread, a mention and reactions
if (wanted('chat')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await channel(page, 'text', 'dev-log').click()
  await alignMessageList(page)
  await page.waitForTimeout(800)
  await shot(page, 'chat')
  await page.context().close()
}

// 1b. The thread under the save-bug report
if (wanted('thread')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await channel(page, 'text', 'dev-log').click()
  await page.getByRole('button', { name: /Open thread/ }).first().click()
  await page.getByText('save.tmp').first().waitFor()
  await alignMessageList(page)
  await page.waitForTimeout(600)
  await shot(page, 'thread')
  await page.context().close()
}

// 1c. Unread messages and a mention: #general with the divider
if (wanted('unread')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await page.waitForTimeout(1000)
  await channel(page, 'text', 'general').click()
  await page.waitForTimeout(1500)
  await alignMessageList(page)
  await shot(page, 'unread')
  await page.context().close()
}

// 2. Roles editor
if (wanted('roles')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/admin/roles')
  await page.waitForTimeout(1200)
  await page.getByRole('list', { name: /roles/i }).getByText('Devs').first().click()
  await page.waitForTimeout(500)
  await shot(page, 'roles')
  await page.context().close()
}

// 2b. View community as Player
if (wanted('view-as')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/admin/roles')
  await page.waitForTimeout(1200)
  await page.getByRole('list', { name: /roles/i }).getByText('Player').first().click()
  await page.waitForTimeout(400)
  await page.getByTestId('role-view-as').click()
  await page.getByRole('heading', { name: 'Community as Player' }).waitFor()
  await page.waitForTimeout(500)
  await shot(page, 'view-as')
  await page.context().close()
}

// 3. Webhook settings (the secret URL is shown only once and never captured)
if (wanted('webhooks')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  const row = channel(page, 'text', 'dev-log')
  await row.click()
  await alignMessageList(page)
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Webhooks/ }).click()
  await page.getByRole('dialog').waitFor()
  await page.waitForTimeout(500)
  await page.getByRole('dialog').getByRole('button', { name: /settings/i }).first().click()
  await page.waitForTimeout(600)
  await shot(page, 'webhooks')
  await page.context().close()
}

// 4a. Pinned messages: the rules and the release schedule
if (wanted('pins')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await channel(page, 'text', 'announcements').click()
  await page.getByTestId('pinned-button').click()
  await page.getByTestId('pinned-item').first().waitFor()
  await page.waitForTimeout(500)
  await shot(page, 'pins')
  await page.context().close()
}

// 4b. A poll with votes, voted by the Owner as well
if (wanted('poll')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await channel(page, 'text', 'playtests').click()
  await page.getByTestId('poll').waitFor()
  await page.getByTestId('poll').getByText('Saturday afternoon').click()
  await page.waitForTimeout(600)
  await shot(page, 'poll')
  await page.context().close()
}

// 4c. The emoji picker with the studio's own emoji
if (wanted('emoji-picker')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await channel(page, 'text', 'general').click()
  await page.getByTestId('emoji-button').click()
  await page.getByTestId('emoji-picker').locator('emoji-picker').waitFor()
  await page.waitForTimeout(1000)
  await page.getByTestId('emoji-picker').locator('button.nav-button').first().click()
  await page.waitForTimeout(500)
  await shot(page, 'emoji-picker')
  await page.context().close()
}

// 4d. Turning on two-factor sign-in
if (wanted('two-factor')) {
  const page = await newPage()
  await login(page, 'ines', MEMBER_PASSWORD)
  await page.goto(BASE + '/')
  await page.getByTestId('account-menu-button').click()
  await page.getByTestId('menu-settings').click()
  await page.getByTestId('settings-tab-signin').click()
  await page.getByTestId('two-factor-start').click()
  await page.getByTestId('two-factor-password').fill(MEMBER_PASSWORD)
  await page.getByTestId('two-factor-continue').click()
  await page.getByTestId('qr-code').waitFor()
  await page.waitForTimeout(500)
  await shot(page, 'two-factor')
  await page.context().close()
}

// 4e. Forum (desktop): mods forum with tags and a solved post; Development collapsed so Talks fit cleanly
if (wanted('forum')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await collapseCategory(page, 'Development')
  await channel(page, 'forum', 'mods').click()
  await page.getByTestId('forum-post-card').first().waitFor()
  await page.waitForTimeout(600)
  await shot(page, 'forum')
  await page.context().close()
}

// 4f. Event detail dialog: Playtest night with 3/3 Co-op players, waitlist and RSVP buttons visible
if (wanted('event')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await collapseCategory(page, 'Development')
  await page.getByRole('button', { name: /^Events$/i }).first().click()
  await page.locator('article', { hasText: 'Playtest night' }).first().getByRole('button', { name: /Details/i }).first().click()
  await page.getByTestId('event-roster').first().waitFor()
  await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')]
    const d = dialogs[dialogs.length - 1]
    if (!d) return
    const scroller = [...d.querySelectorAll('*')].find(el => el.scrollHeight > el.clientHeight + 10)
    if (scroller) scroller.scrollTop = Math.min(95, scroller.scrollHeight - scroller.clientHeight)
  })
  await page.waitForTimeout(500)
  await shot(page, 'event')
  await page.context().close()
}

// 4g. Wiki history: Modding guide with 3 revisions and diff
if (wanted('wiki-history')) {
  const page = await newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await collapseCategory(page, 'Development')
  await page.getByTestId('sidebar-wiki').click()
  await page.getByTestId('wiki-tree').getByText('Modding guide').first().click()
  await page.getByTestId('wiki-history').click()
  await page.getByTestId('wiki-diff').first().waitFor()
  await page.waitForTimeout(600)
  await shot(page, 'wiki-history')
  await page.context().close()
}

// 4h. Phone chat (#dev-log at 390x844 @ 2x, scrolled to the real end so the last message sits above the composer)
if (wanted('phone') || wanted('phone-chat')) {
  const ctx = await newContext({ viewport: phoneSize, scale: 2, isMobile: true, hasTouch: true })
  const page = await ctx.newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await page.getByTestId('open-nav').tap()
  await channel(page, 'text', 'dev-log').tap()
  await page.waitForSelector('[data-msg-id]')
  await page.waitForTimeout(500)
  await page.evaluate(() => {
    const first = document.querySelector('[data-msg-id]')
    let list = first.parentElement
    while (list && !/(auto|scroll)/.test(getComputedStyle(list).overflowY)) list = list.parentElement
    list.scrollTop = list.scrollHeight
  })
  await page.waitForTimeout(400)
  if (wanted('phone')) await shot(page, 'phone')
  if (wanted('phone-chat')) await shot(page, 'phone-chat')
  await ctx.close()
}

// 4i. Phone forum (mods forum at 390x844 @ 2x)
if (wanted('phone-forum')) {
  const ctx = await newContext({ viewport: phoneSize, scale: 2, isMobile: true, hasTouch: true })
  const page = await ctx.newPage()
  await login(page, ADMIN_USER, ADMIN_PASSWORD)
  await page.goto(BASE + '/')
  await page.getByTestId('open-nav').tap()
  await channel(page, 'forum', 'mods').tap()
  await page.getByTestId('forum-post-card').first().waitFor()
  await page.waitForTimeout(600)
  await shot(page, 'phone-forum')
  await ctx.close()
}

// 5. Talk with screen share (talk-screenshare, phone-talk, safety-code, operations, guest-link, guest-door, clip-share-layers)
if (wanted('talk') || wanted('phone-talk') || wanted('safety-code') || wanted('operations') || wanted('guest-link') || wanted('guest-door') || wanted('clip-share-layers')) {
  const sharer = await newPage(fakeScreen, { scale: 1 })
  const viewer = await newPage()
  const member = await newPage(undefined, { scale: 1 })
  await login(sharer, 'theo', MEMBER_PASSWORD)
  await login(viewer, ADMIN_USER, ADMIN_PASSWORD)
  await login(member, 'priya', MEMBER_PASSWORD)
  for (const p of [sharer, viewer, member]) {
    await p.goto(BASE + '/')
    await channel(p, 'voice', 'Stand-up').click()
    await p.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
    await dismissTalkNoticeBanner(p)
  }
  await sharer.getByRole('button', { name: /Share screen/i }).first().click()
  await viewer.getByTestId('screen-card').getByRole('button', { name: /Watch/i }).click()
  await viewer.getByTestId('stage').waitFor({ timeout: 30000 })
  await viewer.getByTestId('screen-layer-button').waitFor({ timeout: 30000 })
  await waitForShareVideo(viewer)
  await viewer.waitForTimeout(5000)

  if (wanted('talk')) {
    await viewer.getByTestId('screen-layer-button').click()
    await viewer.waitForTimeout(600)
    await shot(viewer, 'talk-screenshare')
    await viewer.keyboard.press('Escape')
    await viewer.waitForTimeout(300)
  }

  if (wanted('safety-code')) {
    await viewer.getByRole('button', { name: /connection|details|stats/i }).first().click()
    await viewer.getByText('Safety code').first().scrollIntoViewIfNeeded()
    await viewer.waitForTimeout(600)
    await shot(viewer, 'safety-code')
    await viewer.keyboard.press('Escape')
    await viewer.waitForTimeout(300)
  }

  if (wanted('guest-link')) {
    await viewer.getByTestId('hop-in').click()
    await viewer.getByTestId('share-link-dialog').waitFor()
    await viewer.waitForTimeout(500)
    await shot(viewer, 'guest-link')
    await viewer.keyboard.press('Escape')
    await viewer.waitForTimeout(300)
  }

  if (wanted('guest-door')) {
    const channelsRes = await api(viewer, 'GET', '/api/channels')
    const allCh = [
      ...(channelsRes.json.uncategorized || []),
      ...(channelsRes.json.categories || []).flatMap(c => c.channels || []),
    ]
    const standupId = allCh.find(c => c.name === 'Stand-up').id
    const linkRes = await api(viewer, 'POST', '/api/guest-links', { channel_id: standupId, hours: 4, max_guests: 10, ask: false })
    if (linkRes.status >= 300) throw new Error(`guest link failed: ${linkRes.status} ${JSON.stringify(linkRes.json)}`)
    const gctx = await newContext({ viewport: phoneSize, scale: 2, isMobile: true, hasTouch: true, colorScheme: 'dark' })
    const gpage = await gctx.newPage()
    await gpage.goto(`${BASE}/j/${linkRes.json.code}`)
    await gpage.getByTestId('guest-door').waitFor()
    await gpage.getByTestId('guest-rules-card').waitFor()
    await gpage.waitForFunction(() => {
      const el = document.querySelector('[data-testid="guest-pow-status"]')
      return el && !/checking|prüf/i.test(el.textContent || '')
    }, { timeout: 20000 })
    await gpage.waitForTimeout(400)
    await shot(gpage, 'guest-door')
    await gctx.close()
    await api(viewer, 'DELETE', `/api/guest-links/${linkRes.json.id}`)
  }

  if (wanted('phone-talk')) {
    const pctx = await newContext({ viewport: phoneSize, scale: 2, isMobile: true, hasTouch: true })
    const ppage = await pctx.newPage()
    await login(ppage, 'ines', MEMBER_PASSWORD)
    await ppage.goto(BASE + '/')
    await ppage.getByTestId('open-nav').tap()
    await channel(ppage, 'voice', 'Stand-up').tap()
    await ppage.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
    await dismissTalkNoticeBanner(ppage)
    const watchBtn = ppage.getByTestId('screen-card').getByRole('button', { name: /Watch/i }).first()
    if (await watchBtn.isVisible({ timeout: 10000 }).catch(() => false)) await watchBtn.tap()
    await waitForShareVideo(ppage)
    await ppage.waitForTimeout(4000)
    await shot(ppage, 'phone-talk')
    await ppage.getByTestId('stage').tap().catch(() => {})
    await ppage.waitForTimeout(250)
    await leaveTalk(ppage)
    await pctx.close()
  }

  if (wanted('operations')) {
    const ops = await newPage()
    await login(ops, ADMIN_USER, ADMIN_PASSWORD)
    await ops.goto(BASE + '/admin/system')
    await ops.waitForTimeout(75000)
    await ops.getByTestId('system-ops').scrollIntoViewIfNeeded()
    await ops.getByTestId('system-ops').evaluate(el => el.scrollIntoView({ block: 'start' }))
    await ops.waitForTimeout(600)
    await shot(ops, 'operations')
    await ops.context().close()
  }

  await leaveTalk(viewer)
  await viewer.context().close()

  if (wanted('clip-share-layers')) {
    const tmp = mkdtempSync(join(tmpdir(), 'mnema-clip-'))
    const rctx = await newContext({ scale: 1, viewport: size, recordVideo: { dir: tmp, size } })
    const rpage = await rctx.newPage()
    const t0 = Date.now()
    await login(rpage, ADMIN_USER, ADMIN_PASSWORD)
    await rpage.goto(BASE + '/')
    await channel(rpage, 'voice', 'Stand-up').click()
    await rpage.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
    await dismissTalkNoticeBanner(rpage)
    await rpage.getByTestId('screen-card').getByRole('button', { name: /Watch/i }).click()
    await rpage.getByTestId('stage').waitFor({ timeout: 30000 })
    await rpage.getByTestId('screen-layer-button').waitFor({ timeout: 30000 })
    await waitForShareVideo(rpage)
    await rpage.waitForTimeout(3500)
    await rpage.getByTestId('screen-layer-button').click()
    await rpage.waitForTimeout(400)
    await rpage.mouse.move(1439, 899)
    const trimStart = (Date.now() - t0) / 1000
    await rpage.waitForTimeout(1600)
    await rpage.getByRole('menu').locator('button', { hasText: /^480p/ }).first().click()
    await rpage.waitForTimeout(600)
    if (!(await rpage.getByRole('menu').isVisible().catch(() => false))) {
      await rpage.getByTestId('screen-layer-button').click()
    }
    await rpage.waitForTimeout(1400)
    await shot(rpage, 'clip-share-layers', OUT, { keepFocus: true })
    if (!(await rpage.getByRole('menu').isVisible().catch(() => false))) {
      await rpage.getByTestId('screen-layer-button').click()
    }
    await rpage.getByRole('menu').locator('button', { hasText: /^Source/ }).first().click()
    await rpage.waitForTimeout(600)
    if (!(await rpage.getByRole('menu').isVisible().catch(() => false))) {
      await rpage.getByTestId('screen-layer-button').click()
    }
    await rpage.mouse.move(1439, 899)
    await rpage.waitForTimeout(2600)
    const video = rpage.video()
    await leaveTalk(rpage)
    await rctx.close()
    const rawPath = await video.path()
    encodeClip(rawPath, 'share-layers', trimStart, 7.5)
    rmSync(tmp, { recursive: true, force: true })
  }

  for (const p of [sharer, member]) {
    await leaveTalk(p)
    await p.context().close()
  }
}

// 6. Voice Talk (talk-voice + clip-talk-speaking): Playtest night with Sam, Leo, Noor, Maren.
// Only one member speaks at a time via controllable speaking detector.
if (wanted('talk-voice') || wanted('clip-talk-speaking')) {
  const sam = await newPage(fakeMicInit, { initArg: false, scale: 1 })
  const leo = await newPage(fakeMicInit, { initArg: false, scale: 1 })
  const noor = await newPage(fakeMicInit, { initArg: false, scale: 1 })
  await login(sam, 'sam', MEMBER_PASSWORD)
  await login(leo, 'leo', MEMBER_PASSWORD)
  await login(noor, 'noor', MEMBER_PASSWORD)
  for (const p of [sam, leo, noor]) {
    await p.goto(BASE + '/')
    await channel(p, 'voice', 'Playtest night').click()
    await p.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
    await dismissTalkNoticeBanner(p)
  }

  if (wanted('talk-voice')) {
    const maren = await newPage(fakeMicInit, { initArg: false })
    await login(maren, ADMIN_USER, ADMIN_PASSWORD)
    await maren.goto(BASE + '/')
    await collapseCategory(maren, 'Development')
    await channel(maren, 'voice', 'Playtest night').click()
    await maren.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
    await dismissTalkNoticeBanner(maren)
    await maren.waitForTimeout(1000)
    // Transition false -> true AFTER maren is in the room so voice_speaking broadcasts to maren.
    await sam.evaluate(() => window.__setSpeaking(true))
    await maren.waitForTimeout(1800)
    await shot(maren, 'talk-voice')
    await sam.evaluate(() => window.__setSpeaking(false))
    await maren.waitForTimeout(500)
    await leaveTalk(maren)
    await maren.context().close()
  }

  if (wanted('clip-talk-speaking')) {
    await sam.evaluate(() => window.__setSpeaking(false))
    await leo.evaluate(() => window.__setSpeaking(false))
    const tmp = mkdtempSync(join(tmpdir(), 'mnema-clip-'))
    const rctx = await newContext({ init: fakeMicInit, initArg: false, scale: 1, viewport: size, recordVideo: { dir: tmp, size } })
    const rpage = await rctx.newPage()
    const t0 = Date.now()
    await login(rpage, ADMIN_USER, ADMIN_PASSWORD)
    await rpage.goto(BASE + '/')
    await collapseCategory(rpage, 'Development')
    await channel(rpage, 'voice', 'Playtest night').click()
    await rpage.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
    await dismissTalkNoticeBanner(rpage)
    await rpage.waitForTimeout(1000)
    await sam.evaluate(() => window.__setSpeaking(true))
    await rpage.waitForTimeout(1200)
    await parkPointer(rpage)
    const trimStart = (Date.now() - t0) / 1000
    await rpage.waitForTimeout(1500)
    await shot(rpage, 'clip-talk-speaking')
    await rpage.waitForTimeout(2000)
    await sam.evaluate(() => window.__setSpeaking(false))
    await leo.evaluate(() => window.__setSpeaking(true))
    await rpage.waitForTimeout(3900)
    const video = rpage.video()
    await leaveTalk(rpage)
    await rctx.close()
    const rawPath = await video.path()
    encodeClip(rawPath, 'talk-speaking', trimStart, 7.6)
    rmSync(tmp, { recursive: true, force: true })
  }

  for (const p of [sam, leo, noor]) {
    await leaveTalk(p)
    await p.context().close()
  }
}

// 7. Stage (stage + clip-stage-hand): Theo speaking on Dev Q&A, Leo raises hand, Sam & Noor listening.
if (wanted('stage') || wanted('clip-stage-hand')) {
  // Theo joins FIRST so the Stage manager is seated before the audience raises hands.
  const theo = await newPage(fakeMicInit, { initArg: true })
  await login(theo, 'theo', MEMBER_PASSWORD)
  await theo.goto(BASE + '/')
  await collapseCategory(theo, 'Development')
  await channel(theo, 'voice', 'Dev Q&A').click()
  await theo.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
  await dismissTalkNoticeBanner(theo)
  await theo.getByTestId('stage-hands').waitFor({ timeout: 15000 })

  const leo = await newPage(fakeMicInit, { initArg: false, scale: 1 })
  const sam = await newPage(fakeMicInit, { initArg: false, scale: 1 })
  const noor = await newPage(fakeMicInit, { initArg: false, scale: 1 })
  await login(leo, 'leo', MEMBER_PASSWORD)
  await login(sam, 'sam', MEMBER_PASSWORD)
  await login(noor, 'noor', MEMBER_PASSWORD)
  for (const p of [leo, sam, noor]) {
    await p.goto(BASE + '/')
    await channel(p, 'voice', 'Dev Q&A').click()
    await p.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
    await dismissTalkNoticeBanner(p)
  }
  await theo.waitForTimeout(1000)

  if (wanted('stage')) {
    await leo.getByTestId('stage-raise-hand').click()
    await theo.getByTestId('stage-hand').first().waitFor({ timeout: 15000 })
    await theo.evaluate(() => window.__setSpeaking(true))
    await theo.waitForTimeout(1200)
    await shot(theo, 'stage')
    // Lower Leo's hand cleanly so clip-stage-hand starts with no raised hands.
    await leo.getByTestId('stage-raise-hand').click().catch(() => {})
    await theo.getByTestId('stage-hand').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  }

  await leaveTalk(theo)
  await theo.context().close()

  if (wanted('clip-stage-hand')) {
    const tmp = mkdtempSync(join(tmpdir(), 'mnema-clip-'))
    const rctx = await newContext({ init: fakeMicInit, initArg: true, scale: 1, viewport: size, recordVideo: { dir: tmp, size } })
    const rpage = await rctx.newPage()
    const t0 = Date.now()
    await login(rpage, 'theo', MEMBER_PASSWORD)
    await rpage.goto(BASE + '/')
    await collapseCategory(rpage, 'Development')
    await channel(rpage, 'voice', 'Dev Q&A').click()
    await rpage.getByRole('button', { name: /^Leave/i }).first().waitFor({ timeout: 25000 })
    await dismissTalkNoticeBanner(rpage)
    await rpage.getByTestId('stage-hands').waitFor({ timeout: 15000 })
    await rpage.waitForTimeout(1200)
    await parkPointer(rpage)
    const trimStart = (Date.now() - t0) / 1000
    await rpage.waitForTimeout(1400)
    await leo.getByTestId('stage-raise-hand').click()
    await rpage.getByTestId('stage-hand').first().waitFor({ timeout: 15000 })
    await rpage.waitForTimeout(1600)
    await shot(rpage, 'clip-stage-hand')
    await rpage.getByTestId('stage-accept').first().click()
    await parkPointer(rpage)
    await rpage.waitForTimeout(3800)
    const video = rpage.video()
    await leaveTalk(rpage)
    await rctx.close()
    const rawPath = await video.path()
    encodeClip(rawPath, 'stage-hand', trimStart, 7.0)
    rmSync(tmp, { recursive: true, force: true })
  }

  for (const p of [leo, sam, noor]) {
    await leaveTalk(p)
    await p.context().close()
  }
}

// 8. Clip: message-arrives (#dev-log, Priya types and sends her update).
// Run LAST so this extra message does not alter the static chat/thread/phone shots.
if (wanted('clip-message-arrives')) {
  const priya = await newPage(undefined, { scale: 1 })
  await login(priya, 'priya', MEMBER_PASSWORD)
  await priya.goto(BASE + '/')
  await channel(priya, 'text', 'dev-log').click()
  await priya.waitForSelector('[data-msg-id]')

  const tmp = mkdtempSync(join(tmpdir(), 'mnema-clip-'))
  const rctx = await newContext({ scale: 1, viewport: size, timezoneId: 'Asia/Tokyo', recordVideo: { dir: tmp, size } })
  const rpage = await rctx.newPage()
  const t0 = Date.now()
  await login(rpage, ADMIN_USER, ADMIN_PASSWORD)
  await rpage.goto(BASE + '/')
  await channel(rpage, 'text', 'dev-log').click()
  await alignMessageList(rpage, 'Not any more. This is the part')
  await parkPointer(rpage)
  const trimStart = (Date.now() - t0) / 1000
  await rpage.waitForTimeout(800)
  const composer = priya.locator('textarea, [contenteditable="true"]').first()
  await composer.click()
  await composer.pressSequentially('Recovery path works, save.tmp loads on next start', { delay: 45 })
  await rpage.waitForTimeout(600)
  await composer.press('Enter')
  await rpage.getByText('Recovery path works, save.tmp loads on next start').first().waitFor()
  await rpage.waitForTimeout(1000)
  await shot(rpage, 'clip-message-arrives')
  await rpage.waitForTimeout(2600)
  const video = rpage.video()
  await rctx.close()
  const rawPath = await video.path()
  encodeClip(rawPath, 'message-arrives', trimStart, 7.5)
  rmSync(tmp, { recursive: true, force: true })
  await priya.context().close()
}

for (const p of online) await p.context().close()
await browser.close()
if (existsSync(OUT)) console.log('done ->', OUT)
