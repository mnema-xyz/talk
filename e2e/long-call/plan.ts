// Who does what and when. Times are seconds from the moment everybody hears everybody.

export type Role = 'still' | 'sharer' | 'camera' | 'mute' | 'reload' | 'leave' | 'drops' | 'relay'
export type Step =
  | { at: number, who: string, do: 'mute' | 'camera' | 'share', on: boolean }
  | { at: number, who: string, do: 'reload', times: number }
  | { at: number, who: string, do: 'leave', forS: number }
  | { at: number, who: string, do: 'drop', forS: number, way: 'silent' | 'link' }
  | { at: number, who: '', do: 'restart' }

export interface Plan { seconds: number, roles: Record<Role, string>, steps: Step[] }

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
  const roles = CASTS[cast]
  if (!roles) throw new Error(`no cast ${cast}`)
  if (name === 'calm') return { seconds: clock(11, 40), roles, steps: calm(roles) }
  if (name === 'long') return { seconds: clock(30), roles, steps: alternate(long(roles)) }
  throw new Error(`no plan ${name}`)
}
