package metrics

// GuestCodes counts the codes of guest links that were tried at the door, by
// result: right, wrong (it lets nobody in, whatever the reason), limited (too
// many wrong ones from that address, so it was not looked at).
var GuestCodes = newVec("mnema_guest_codes_total", "Codes of guest links tried at the door, by result", "result")
