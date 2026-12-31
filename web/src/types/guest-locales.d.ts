declare module 'virtual:guest-locales' {
  export const deGuest: Readonly<Record<string, unknown>>
  export const enGuest: Readonly<Record<string, unknown>>
}

/** The words of the voice message player, for a guest's page. */
declare module 'virtual:guest-voice-locales' {
  export const deGuestVoice: import('../guest/lib/guestI18n').GuestMessageTree
  export const enGuestVoice: import('../guest/lib/guestI18n').GuestMessageTree
}

/** The sentences of the call (`voice` and three of `audio`), for a guest in a Talk. */
declare module 'virtual:guest-call-locales' {
  export const deCall: import('../i18n').MessageTree
  export const enCall: import('../i18n').MessageTree
}
