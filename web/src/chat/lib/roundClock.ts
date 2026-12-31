import { serverOffset } from '../../shared/lib/clock'

/** This member's clock, corrected to the server's, which decides what "now" is for a "Who's in?". */
export const roundNow = () => new Date(Date.now() + serverOffset.value)
