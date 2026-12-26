package metrics

// BandwidthRange names the bucket of a bandwidth estimate in bits per second;
// the set of names is fixed, so the label has few values.
func BandwidthRange(bps int) string {
	switch {
	case bps < 500_000:
		return "lt0.5m"
	case bps < 1_000_000:
		return "lt1m"
	case bps < 2_000_000:
		return "lt2m"
	case bps < 4_000_000:
		return "lt4m"
	case bps < 8_000_000:
		return "lt8m"
	case bps < 16_000_000:
		return "lt16m"
	}
	return "ge16m"
}
