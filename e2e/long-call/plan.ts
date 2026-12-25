// Who does what and when. Times are seconds from the moment everybody hears everybody.

export type Role = 'still' | 'sharer' | 'camera' | 'mute' | 'reload' | 'leave' | 'drops' | 'relay'
export type Step =
  | { at: number, who: string, do: 'mute' | 'camera' | 'share', on: boolean }
  | { at: number, who: string, do: 'reload', times: number }
  | { at: number, who: string, do: 'leave', forS: number }
  | { at: number, who: string, do: 'drop', forS: number, way: 'silent' | 'link' }
  | { at: number, who: '', do: 'restart' }

export type Browsers = ('chromium' | 'firefox' | 'webkit')[]
export interface Plan { seconds: number, roles: Partial<Record<Role, string>>, browsers: Browsers, steps: Step[], pairs?: [string, string][] }

const EIGHT: Browsers = ['chromium', 'chromium', 'chromium', 'chromium', 'chromium', 'chromium', 'firefox', 'firefox']

/** m1 to m6 are Chromium, m7 and m8 Firefox; m1 has the lowest id, the member who lets others in. The casts differ in who has the trouble. */
const CASTS: Record<string, Record<Role, string>> = {
  a: { still: 'm1', sharer: 'm2', camera: 'm3', mute: 'm4', reload: 'm5', leave: 'm6', drops: 'm7', relay: 'm8' },
  b: { still: 'm1', sharer: 'm2', reload: 'm3', leave: 'm4', drops: 'm5', relay: 'm6', camera: 'm7', mute: 'm8' },
  c: { reload: 'm1', sharer: 'm2', still: 'm3', camera: 'm4', drops: 'm5', relay: 'm6', leave: 'm7', mute: 'm8' },
}
const clock = (minutes: number, seconds = 0) => minutes * 60 + seconds
const RESTART = clock(20)

/** Nobody touches anything: if this is not whole from end to end, no other number counts. The last minute proves that the harness sees a silence. */
function calm(roles: Record<Role, string>): Step[] {
  return [
    { at: 5, who: roles.still, do: 'camera', on: true },
    { at: 15, who: roles.camera, do: 'camera', on: true },
    { at: 25, who: roles.sharer, do: 'share', on: true },
    { at: clock(10, 45), who: roles.mute, do: 'mute', on: true },
    { at: clock(11), who: roles.mute, do: 'mute', on: false },
    { at: clock(11, 10), who: roles.drops, do: 'drop', forS: 8, way: 'silent' },
  ]
}

function long(roles: Record<Role, string>): Step[] {
  const steps: Step[] = [
    { at: 20, who: roles.still, do: 'camera', on: true },
    { at: 40, who: roles.sharer, do: 'share', on: true },
    { at: clock(14), who: roles.sharer, do: 'share', on: false },
    { at: clock(15), who: roles.sharer, do: 'share', on: true },
    { at: RESTART, who: '', do: 'restart' },
  ]
  // The camera goes on for 70 s, off for 10, on for 30, off for 20, and again; nothing right around the restart, where it is on.
  for (let at = 60; at < clock(29); at += 130) {
    for (const [after, on] of [[0, true], [70, false], [80, true], [110, false]] as const) {
      const when = at + after
      if (when > RESTART - 100 && when < RESTART + 60) continue
      steps.push({ at: when, who: roles.camera, do: 'camera', on })
    }
  }
  for (let at = 100; at < clock(29); at += 75) {
    if (at > RESTART - 45 && at < RESTART + 30) continue
    steps.push({ at, who: roles.mute, do: 'mute', on: true }, { at: at + 20, who: roles.mute, do: 'mute', on: false })
  }
  for (const [at, times] of [[clock(3), 1], [clock(7), 1], [clock(11), 2], [clock(17), 1], [clock(23), 1], [clock(26, 30), 2]] as const) steps.push({ at, who: roles.reload, do: 'reload', times })
  for (const [at, forS] of [[clock(5), 30], [clock(12, 40), 100], [clock(24, 20), 15]] as const) steps.push({ at, who: roles.leave, do: 'leave', forS })
  for (const [at, forS, way] of [[clock(1, 45), 5, 'silent'], [clock(6, 10), 8, 'link'], [clock(9), 14, 'silent'], [clock(16), 11, 'link'], [clock(22), 6, 'silent'], [clock(25, 20), 14, 'link']] as const) steps.push({ at, who: roles.drops, do: 'drop', forS, way })
  return steps
}

/** One restart a minute: every one makes all eight members build a new connection. */
function restarts(roles: Record<Role, string>): Step[] {
  return [
    { at: 5, who: roles.still, do: 'camera', on: true },
    { at: 10, who: roles.camera, do: 'camera', on: true },
    { at: 15, who: roles.sharer, do: 'share', on: true },
    ...Array.from({ length: 14 }, (_, i): Step => ({ at: 60 + i * 75, who: '', do: 'restart' })),
  ]
}

/** Safari's engine runs on macOS machines only, without networks of its own, and those stop answering after some twenty minutes: three members, twelve minutes. */
function webkit(): Step[] {
  return [
    { at: 5, who: 'm1', do: 'camera', on: true },
    { at: 90, who: 'm2', do: 'mute', on: true }, { at: 105, who: 'm2', do: 'mute', on: false },
    { at: 120, who: 'm2', do: 'camera', on: true }, { at: 170, who: 'm2', do: 'camera', on: false }, { at: 180, who: 'm2', do: 'camera', on: true },
    { at: 230, who: 'm2', do: 'reload', times: 1 },
    { at: 290, who: 'm3', do: 'reload', times: 1 },
    { at: 340, who: 'm2', do: 'leave', forS: 20 },
    { at: 400, who: 'm2', do: 'reload', times: 2 },
    { at: 500, who: '', do: 'restart' },
    { at: 600, who: 'm1', do: 'reload', times: 1 },
    { at: 660, who: 'm2', do: 'mute', on: true }, { at: 675, who: 'm2', do: 'mute', on: false },
  ]
}

/** Makes the camera and mute steps of a member alternate, whatever was left out around the restart. */
function alternate(steps: Step[]): Step[] {
  const now = new Map<string, boolean>()
  return [...steps].sort((a, b) => a.at - b.at).filter((step) => {
    if (step.do !== 'camera' && step.do !== 'mute' && step.do !== 'share') return true
    const key = `${step.who} ${step.do}`
    if ((now.get(key) ?? false) === step.on) return false
    now.set(key, step.on)
    return true
  })
}

export function planOf(name: string, cast: string): Plan {
  if (name === 'webkit') return { seconds: clock(12), roles: { still: 'm1' }, browsers: ['webkit', 'webkit', 'chromium'], steps: webkit() }
  // Calls of two people, each with a restart in the middle: the call is over then, and both have to be told.
  if (name === 'pairs') return { seconds: 0, roles: { relay: 'm8' }, browsers: EIGHT, steps: [], pairs: [['m1', 'm2'], ['m7', 'm3'], ['m4', 'm8'], ['m5', 'm6']] }
  const roles = CASTS[cast]
  if (!roles) throw new Error(`no cast ${cast}`)
  if (name === 'calm') return { seconds: clock(11, 40), roles, browsers: EIGHT, steps: calm(roles) }
  if (name === 'restarts') return { seconds: clock(19), roles, browsers: EIGHT, steps: restarts(roles) }
  if (name === 'long') return { seconds: clock(30), roles, browsers: EIGHT, steps: alternate(long(roles)) }
  throw new Error(`no plan ${name}`)
}
