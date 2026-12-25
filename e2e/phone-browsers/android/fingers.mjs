// The fingers on the Android emulator: opens the page in each kind of window, presses its buttons, answers the questions,
// goes home, locks the phone. node fingers.mjs <out> [case ...]
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [out = 'out', ...only] = process.argv.slice(2)
mkdirSync(out, { recursive: true })
let name = ''
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
const adb = (...args) => { try { return execFileSync('adb', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (error) { return `${error.stdout ?? ''}` } }
const shell = (...args) => adb('shell', ...args)
const note = (text) => { const line = `${Date.now()} ${name}: ${text}`; console.log(line); appendFileSync(join(out, 'fingers.txt'), `${line}\n`) }
const shot = (what) => { try { writeFileSync(join(out, `${name}-${what}.png`), execFileSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 1 << 26, timeout: 20_000 })) } catch { note(`no picture ${what}`) } }
const url = (as) => `http://127.0.0.1:8090/phone?as=${as}`

/** What is on the screen: texts and where they are. */
function screen() {
  const xml = adb('exec-out', 'uiautomator', 'dump', '/dev/tty')
  return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
    const of = (key) => new RegExp(` ${key}="([^"]*)"`).exec(node)?.[1] ?? ''
    const [x1, y1, x2, y2] = (of('bounds').match(/\d+/g) ?? [0, 0, 0, 0]).map(Number)
    return { text: (of('text') || of('content-desc')).replaceAll('&quot;', '"').replaceAll('&amp;', '&').replaceAll('&#10;', ' '), app: of('package'), id: of('resource-id'), x: (x1 + x2) / 2, y: (y1 + y2) / 2, high: y2 - y1 }
  })
}
const tap = (node) => shell('input', 'tap', String(Math.round(node.x)), String(Math.round(node.y)))
async function press(label, tries = 8) {
  for (let i = 0; i < tries; i++) {
    const found = screen().find(node => node.text === label && node.high > 4)
    if (found) { tap(found); return true }
    if (i >= 2) shell('input', 'swipe', '500', '1500', '500', '900', '200')
    await pause(500)
  }
  note(`no button ${label}`)
  return false
}
// REFUSE=yes: a person who wants to listen only.
const YES = process.env.REFUSE === 'yes' ? [/^Never allow$/, /^Don.t allow$/] : [/^While using the app$/, /^Allow this time$/, /^Allow while visiting the site$/, /^While visiting the site$/, /^Only this time$/, /^Allow$/, /^Continue$/]
async function answer(seconds, tag) {
  let count = 0
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    const nodes = screen()
    const yes = YES.map(one => nodes.find(node => one.test(node.text))).find(Boolean)
    if (yes) {
      count++
      note(`question ${count} (${tag}) of ${yes.app}: ${nodes.filter(node => node.app === yes.app && node.text && node.text.length < 160 && !/^Way/.test(node.text)).map(node => `"${node.text}"`).slice(0, 14).join(' / ')}`)
      shot(`${tag}-question${count}`)
      tap(yes)
      note(`pressed ${yes.text}`)
    }
    await pause(300)
  }
  if (!count) note(`no question (${tag})`)
}
const inFront = () => /mCurrentFocus=.*?\s(\S+\/\S+)\}/.exec(shell('dumpsys', 'window'))?.[1] ?? /topResumedActivity.*?\s(\S+\/\S+)/.exec(shell('dumpsys', 'activity', 'activities'))?.[1] ?? '?'

/** What the phone itself says about whoever records: an app in the background may go on and get silence. */
function recorders(when) {
  const lines = shell('dumpsys', 'audio').split('\n').filter(line => /source client=.*silenced:/.test(line)).map(line => `${/pack:(\S+)/.exec(line)?.[1]} silenced:${/silenced:(\w+)/.exec(line)?.[1]}`)
  const services = shell('dumpsys', 'activity', 'services', 'com.android.chrome').split('\n').filter(line => /ServiceRecord\{|isForeground=|[tT]ypes?=|allowWhileInUse|mAllowWhileInUse|allowWiu/.test(line)).map(line => line.trim().replace(/^\* ServiceRecord\{\S+ \S+ com.android.chrome\/\S*\.(\w+).*/, 'SERVICE $1').slice(0, 150)).filter(line => !/Sandboxed|Privileged/.test(line)).slice(0, 14)
  note(`${when}: records ${lines.join(', ') || 'nobody'}; services ${services.join(' | ') || 'none'}`)
}

async function walk(ways) {
  let there = false
  for (const end = Date.now() + 60_000; Date.now() < end && !there;) {
    const nodes = screen()
    there = nodes.some(node => node.text === 'Start microphone')
    // Questions of a browser that was never used.
    const first = nodes.find(node => /^(Use without an account|No thanks|Accept & continue|Got it|Skip|Not now|Stay signed out)$/.test(node.text))
    if (!there && first) { note(`welcome: ${first.text}`); tap(first) }
    await pause(500)
  }
  note(`page ${there ? 'is there' : 'is NOT there'}, in front ${inFront()}`)
  shot('loaded')
  if (!await press('Start microphone')) return
  note('pressed start')
  await answer(9, 'first')
  await pause(4000)
  shot('running')
  recorders('in front')
  note('home')
  shell('input', 'keyevent', 'KEYCODE_HOME')
  await pause(12_000)
  recorders('at home')
  shot('home')
  note('back')
  await back()
  await pause(6000)
  shot('back')
  note(`back: in front ${inFront()}`)
  note('lock')
  shell('input', 'keyevent', 'KEYCODE_SLEEP')
  await pause(12_000)
  recorders('locked')
  note('unlock')
  shell('input', 'keyevent', 'KEYCODE_WAKEUP')
  shell('wm', 'dismiss-keyguard')
  await pause(6000)
  shot('unlocked')
  note('load again')
  for (let i = 0; i < 2; i++) shell('input', 'swipe', '500', '900', '500', '1500', '200')
  if (await press('Load again')) {
    await pause(4000)
    await press('Start microphone')
    await answer(6, 'again')
    await pause(3000)
  }
  for (const way of ways) {
    note(`way ${way}`)
    if (!await press(`Way ${way}`)) continue
    await pause(3500)
    note(`way ${way}: in front ${inFront()}`)
    shot(`way${way}`)
    await open()
    await pause(3000)
  }
}

let open = async () => undefined
let back = async () => undefined
const start = (app, mode) => async () => { shell('am', 'force-stop', app); shell('am', 'start', '-n', `${app}/test.phone.Main`, '--es', 'mode', mode, '--es', 'url', url(name)) }
const recent = async () => { shell('input', 'keyevent', 'KEYCODE_APP_SWITCH'); await pause(1500); shot('recents'); shell('input', 'tap', '540', '1100') }
// Chrome may show notifications, or the person said no to them (what it asks at its first start).
const notify = (yes) => { shell('pm', yes ? 'grant' : 'revoke', 'com.android.chrome', 'android.permission.POST_NOTIFICATIONS'); if (!yes) shell('pm', 'set-permission-flags', 'com.android.chrome', 'android.permission.POST_NOTIFICATIONS', 'user-fixed') }
const cases = {
  'chrome-notify': { before: () => notify(true), open: async () => { shell('am', 'start', '-a', 'android.intent.action.VIEW', '-p', 'com.android.chrome', '-d', url(name)) }, ways: [] },
  'tab-notify': { before: () => notify(true), open: start('test.phone', 'tab'), ways: [] },
  chrome: { open: async () => { shell('am', 'start', '-a', 'android.intent.action.VIEW', '-p', 'com.android.chrome', '-d', url(name)) }, ways: [4, 5, 6, 7] },
  tab: { open: start('test.phone', 'tab'), ways: [1, 2, 3, 4, 5, 6, 7] },
  // The same, but the person comes back over the app's own icon instead of the list of open apps.
  'tab-icon': { open: start('test.phone', 'tab'), back: async () => { shell('am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-f', '0x10200000', '-n', 'test.phone/test.phone.Main'); await pause(1500) }, ways: [] },
  web: { open: start('test.phone', 'web'), ways: [1, 2, 3, 4, 5, 6, 7] },
  'web-grant': { open: start('test.phone', 'web-grant'), ways: [1, 5] },
  'web-refused': { before: () => { shell('pm', 'revoke', 'test.phone', 'android.permission.RECORD_AUDIO'); shell('pm', 'set-permission-flags', 'test.phone', 'android.permission.RECORD_AUDIO', 'user-fixed') }, open: start('test.phone', 'web-grant'), ways: [1] },
  'web-nokey': { open: start('test.phone.nokey', 'web-grant'), ways: [1] },
}
/** The Talk itself, as a member with the phone uses it (talk/call.ts gives the address). */
async function talk() {
  name = 'talk'
  shell('am', 'start', '-a', 'android.intent.action.VIEW', '-p', 'com.android.chrome', '-d', `'${readFileSync(join(out, 'enter.txt'), 'utf8')}'`)
  const row = () => screen().find(node => node.text.includes('Safari call') && node.high > 10 && node.x > 0)
  for (let i = 0; i < 30 && !row(); i++) {
    const welcome = screen().find(node => /^(No thanks|Use without an account|Not now)$/.test(node.text))
    if (welcome) { note(`welcome: ${welcome.text}`); tap(welcome); await pause(1500) }
    if (screen().some(node => node.text === 'Open channel list')) { note('the app is there'); shot('app'); await press('Open channel list', 1) }
    await pause(1500)
  }
  shot('drawer')
  const found = row()
  if (!found) return note('no row for the Talk')
  tap(found)
  note('pressed the Talk')
  await answer(9, 'join')
  await pause(12_000)
  shot('in-talk')
  recorders('in front')
  note('home')
  shell('input', 'keyevent', 'KEYCODE_HOME')
  await pause(process.env.REFUSE === 'yes' ? 45_000 : 20_000)
  recorders('at home')
  shot('home')
  note('back')
  await recent()
  await pause(10_000)
  shot('back')
  note('lock')
  shell('input', 'keyevent', 'KEYCODE_SLEEP')
  await pause(40_000)
  recorders('locked')
  note('unlock')
  shell('input', 'keyevent', 'KEYCODE_WAKEUP')
  shell('wm', 'dismiss-keyguard')
  await pause(15_000)
  shot('unlocked')
  note('load again')
  shell('input', 'keyevent', 'KEYCODE_F5')
  await answer(12, 'reload')
  await pause(10_000)
  shot('reloaded')
  note('end')
}
if (process.env.NOTIFY === 'yes') notify(true)
if (only.includes('talk')) await talk()
for (const [each, how] of Object.entries(cases)) {
  if (only.length && !only.includes(each)) continue
  name = each
  how.before?.()
  open = how.open
  back = how.back ?? recent
  try {
    await open()
    await walk(how.ways)
  } catch (error) { note(`broke off: ${error}`) }
  shell('input', 'keyevent', 'KEYCODE_HOME')
  shell('am', 'force-stop', 'com.android.chrome')
}
