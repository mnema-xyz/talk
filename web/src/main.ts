import { isGuestPath } from './shared/lib/guestPath'

// Guest links (/j/{code}) load a standalone entry without the members' app,
// Pinia stores, media stack or member translations, so phones open them fast.
if (isGuestPath(window.location.pathname)) {
  await import('./guest/boot')
} else {
  await import('./memberBoot')
}
