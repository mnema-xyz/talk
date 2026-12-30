// Which Talk the guest is in ('' outside one), for what is shown in its chat.
import type { InjectionKey } from 'vue'

export const GUEST_TALK: InjectionKey<() => string> = Symbol('guest talk')
