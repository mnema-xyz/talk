// Door workflow composable for /j/{code}: resumes an active visit on reload, asks first in a tab that was not on it,
// runs the proof-of-work challenge in the background while the person types,
// handles rule changes and ticket refresh without losing their input.
import { computed, ref, shallowRef, type Ref } from 'vue'
import type { GuestCheckAnswer, GuestMe, GuestWaitAnswer } from '../../types/rest'
import { GuestApiError, type GuestApi } from '../lib/guestApi'
import { solveProof, type SolveOptions } from '../lib/proof'
import { within } from '../../shared/lib/within'
import { forgetVisit, isThisTabsVisit, keepVisitInTab } from '../lib/guestTab'
import { endKindFromCheck, endKindFromEnterError, endKindFromWait, type GuestEndKind } from '../lib/guestRules'
import { t } from '../lib/guestI18n'

export type DoorPhase = 'loading' | 'resume' | 'door' | 'waiting' | 'inside' | 'ended'
export type CheckStatus = 'checking' | 'ready' | 'failed'
export type SolveFn = (challenge: string, tasks: number, bits: number, opts?: SolveOptions) => Promise<number[]>

export interface UseGuestDoorOptions {
  code: string
  api: GuestApi
  solve?: SolveFn
  now?: () => number
}

const TICKET_MAX_AGE_MS = 4 * 60 * 1000
export const ASK_EVERY_MS = 3000
/** One question may take so long; then the next one goes out. */
const ASK_LIMIT_MS = 10_000
/** Without a word from the server for so long the question is lost: it forgets a page that does not ask for 30 s. */
export const ASK_LOST_MS = 40_000

interface DoorCtx {
  code: string
  api: GuestApi
  solve: SolveFn
  now: () => number
  phase: Ref<DoorPhase>
  checkStatus: Ref<CheckStatus>
  communityName: Ref<string>
  communityIcon: Ref<string>
  checkAnswer: Ref<GuestCheckAnswer | null>
  me: Ref<GuestMe | null>
  endKind: Ref<GuestEndKind | null>
  name: Ref<string>
  accepted: Ref<boolean>
  entering: Ref<boolean>
  doorError: Ref<string>
  controller: AbortController | null
  ticketAt: number
  pendingEnter: boolean
  retriedTicket: boolean
}

function isAborted(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError'
}

function endVisit(ctx: DoorCtx, kind: GuestEndKind): void {
  ctx.entering.value = false
  ctx.pendingEnter = false
  ctx.endKind.value = kind
  ctx.phase.value = 'ended'
}

function resetAbort(ctx: DoorCtx): AbortSignal {
  ctx.controller?.abort()
  ctx.controller = new AbortController()
  return ctx.controller.signal
}

async function runCheck(ctx: DoorCtx, signal: AbortSignal): Promise<boolean> {
  ctx.checkStatus.value = 'checking'
  try {
    const challenge = await ctx.api.createChallenge(signal)
    const solution = await ctx.solve(challenge.challenge, challenge.tasks, challenge.bits, { signal })
    const answer = await ctx.api.checkLink(ctx.code, challenge.challenge, solution, signal)
    if (signal.aborted) return false
    const ended = endKindFromCheck(answer)
    if (ended) { endVisit(ctx, ended); return false }
    ctx.checkAnswer.value = answer
    ctx.ticketAt = ctx.now()
    ctx.checkStatus.value = 'ready'
    return true
  } catch (err) {
    if (isAborted(err)) return false
    if (err instanceof GuestApiError && err.status === 404) { endVisit(ctx, 'link'); return false }
    ctx.checkStatus.value = 'failed'
    ctx.doorError.value = err instanceof GuestApiError ? err.message : t('guest.errors.network')
    ctx.entering.value = false
    ctx.pendingEnter = false
    return false
  }
}

async function handleEnterFailure(ctx: DoorCtx, err: unknown, signal: AbortSignal): Promise<void> {
  if (!(err instanceof GuestApiError)) {
    ctx.doorError.value = t('guest.errors.network')
    ctx.entering.value = false
    return
  }
  const ended = endKindFromEnterError(err.status, err.rawMessage)
  if (ended) { endVisit(ctx, ended); return }
  if (err.rawMessage === 'the rules have changed: read them again') {
    ctx.accepted.value = false
    ctx.doorError.value = err.message
    ctx.entering.value = false
    await runCheck(ctx, signal)
    return
  }
  if (err.rawMessage === 'the ticket is used or too old: check the link again' && !ctx.retriedTicket) {
    ctx.retriedTicket = true
    if (await runCheck(ctx, signal)) await completeEnter(ctx, signal)
    return
  }
  ctx.doorError.value = err.message
  ctx.entering.value = false
}

const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

function comeIn(ctx: DoorCtx, visit: GuestMe): void {
  keepVisitInTab(visit.id)
  ctx.me.value = visit
  ctx.entering.value = false
  ctx.phase.value = 'inside'
}

/** The link asks: waits until somebody inside says yes, or the server says that it is over. */
async function waitForYes(ctx: DoorCtx, wait: string, signal: AbortSignal): Promise<void> {
  ctx.entering.value = false
  ctx.phase.value = 'waiting'
  let heard = ctx.now()
  for (;;) {
    await pause(ASK_EVERY_MS)
    if (signal.aborted) return
    // Refused for once, or no line: the question stays open for a while, so it is asked again.
    const answer: GuestMe | GuestWaitAnswer | null = await within(ctx.api.askAgain(wait, signal), ASK_LIMIT_MS, null).catch(() => null)
    if (signal.aborted) return
    if (!answer) {
      if (ctx.now() - heard < ASK_LOST_MS) continue
      endVisit(ctx, 'no_answer')
      return
    }
    heard = ctx.now()
    if (!('state' in answer)) { comeIn(ctx, answer); return }
    if (answer.state === 'waiting') continue
    endVisit(ctx, endKindFromWait(answer.state))
    return
  }
}

async function completeEnter(ctx: DoorCtx, signal: AbortSignal): Promise<void> {
  const answer = ctx.checkAnswer.value
  if (!answer) { ctx.entering.value = false; return }
  if (!answer.ticket || ctx.now() - ctx.ticketAt >= TICKET_MAX_AGE_MS) {
    if (!(await runCheck(ctx, signal))) return
  }
  const ticket = ctx.checkAnswer.value?.ticket ?? ''
  if (!ticket) { ctx.entering.value = false; return }
  try {
    const version = ctx.checkAnswer.value?.rules?.version ?? 0
    const visit = await ctx.api.enter(ticket, ctx.name.value.trim(), version, signal)
    if (signal.aborted) return
    if (!('state' in visit)) comeIn(ctx, visit)
    else if (visit.wait) await waitForYes(ctx, visit.wait, signal)
  } catch (err) {
    if (!isAborted(err)) await handleEnterFailure(ctx, err, signal)
  }
}

async function startDoor(ctx: DoorCtx): Promise<void> {
  const signal = resetAbort(ctx)
  ctx.doorError.value = ''
  ctx.endKind.value = null
  ctx.entering.value = false
  ctx.pendingEnter = false
  ctx.retriedTicket = false
  ctx.phase.value = 'loading'
  void ctx.api.fetchHealth(signal).then(info => {
    if (!info || signal.aborted) return
    if (info.communityName) ctx.communityName.value = info.communityName
    if (info.communityIcon) ctx.communityIcon.value = info.communityIcon
  })
  try {
    const active = await ctx.api.getMe(signal)
    if (signal.aborted) return
    if (active) {
      ctx.me.value = active
      ctx.phase.value = isThisTabsVisit(active.id) ? 'inside' : 'resume'
      return
    }
  } catch (err) {
    if (isAborted(err)) return
  }
  if (!ctx.code) { endVisit(ctx, 'link'); return }
  ctx.phase.value = 'door'
  const ok = await runCheck(ctx, signal)
  if (ok && ctx.pendingEnter) {
    ctx.pendingEnter = false
    await completeEnter(ctx, signal)
  }
}

async function submitDoor(ctx: DoorCtx, hasRules: boolean): Promise<void> {
  if (ctx.entering.value) return
  ctx.doorError.value = ''
  if (!ctx.name.value.trim()) { ctx.doorError.value = t('guest.door.nameRequired'); return }
  if (!ctx.accepted.value) {
    ctx.doorError.value = t(hasRules ? 'guest.door.rulesRequired' : 'guest.door.privacyRequired')
    return
  }
  ctx.entering.value = true
  ctx.retriedTicket = false
  const signal = ctx.controller?.signal ?? resetAbort(ctx)
  if (ctx.checkStatus.value === 'checking') { ctx.pendingEnter = true; return }
  if (ctx.checkStatus.value === 'failed' && !(await runCheck(ctx, signal))) return
  await completeEnter(ctx, signal)
}

/** "Continue as …": the visit may have ended while the question stood, then the door opens as for anybody. */
async function continueVisit(ctx: DoorCtx): Promise<void> {
  if (ctx.entering.value) return
  ctx.doorError.value = ''
  ctx.entering.value = true
  const signal = resetAbort(ctx)
  try {
    const visit = await ctx.api.getMe(signal)
    if (signal.aborted) return
    if (visit) comeIn(ctx, visit)
    else await startDoor(ctx)
  } catch (err) {
    if (isAborted(err)) return
    ctx.doorError.value = err instanceof GuestApiError ? err.message : t('guest.errors.network')
    ctx.entering.value = false
  }
}

/** "Start new": the old visit ends on the server first. Until it has, the door stays shut. */
async function startNew(ctx: DoorCtx): Promise<void> {
  if (ctx.entering.value) return
  ctx.doorError.value = ''
  ctx.entering.value = true
  try {
    await ctx.api.leave()
  } catch (err) {
    // 401: it is over already.
    if (!(err instanceof GuestApiError && err.status === 401)) {
      ctx.doorError.value = err instanceof GuestApiError ? err.message : t('guest.errors.network')
      ctx.entering.value = false
      return
    }
  }
  forgetVisit()
  ctx.me.value = null
  await startDoor(ctx)
}

export function useGuestDoor(options: UseGuestDoorOptions) {
  const ctx: DoorCtx = {
    code: options.code,
    api: options.api,
    solve: options.solve ?? solveProof,
    now: options.now ?? (() => Date.now()),
    phase: shallowRef<DoorPhase>('loading'),
    checkStatus: shallowRef<CheckStatus>('checking'),
    communityName: shallowRef(''),
    communityIcon: shallowRef(''),
    checkAnswer: ref<GuestCheckAnswer | null>(null),
    me: ref<GuestMe | null>(null),
    endKind: shallowRef<GuestEndKind | null>(null),
    name: shallowRef(''),
    accepted: shallowRef(false),
    entering: shallowRef(false),
    doorError: shallowRef(''),
    controller: null,
    ticketAt: 0,
    pendingEnter: false,
    retriedTicket: false
  }
  const hasRules = computed(() => (ctx.checkAnswer.value?.rules?.version ?? 0) > 0)

  async function leaveVisit(): Promise<void> {
    try { await ctx.api.leave() } catch { /* end locally even if offline */ }
    forgetVisit()
    ctx.me.value = null
    endVisit(ctx, 'left')
  }

  return {
    phase: ctx.phase,
    checkStatus: ctx.checkStatus,
    communityName: ctx.communityName,
    communityIcon: ctx.communityIcon,
    checkAnswer: ctx.checkAnswer,
    me: ctx.me,
    endKind: ctx.endKind,
    name: ctx.name,
    accepted: ctx.accepted,
    entering: ctx.entering,
    doorError: ctx.doorError,
    hasRules,
    start: () => startDoor(ctx),
    submitEnter: () => submitDoor(ctx, hasRules.value),
    continueVisit: () => continueVisit(ctx),
    startNew: () => startNew(ctx),
    endVisit: (kind: GuestEndKind) => endVisit(ctx, kind),
    leaveVisit,
    updateRights: (patch: { can_write: boolean; can_react: boolean; can_speak: boolean }) => {
      if (ctx.me.value) ctx.me.value = { ...ctx.me.value, ...patch }
    },
    dispose: () => { ctx.controller?.abort(); ctx.controller = null }
  }
}
