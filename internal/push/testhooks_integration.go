//go:build integration

package push

// Test-only helpers (build tag integration): a test holds the coalescing
// window open for as long as it needs and ends it itself, so what happens
// inside the window does not have to be faster than a timer.

// HeldPushes is how many pushes wait for their window to end.
func (s *Service) HeldPushes() int {
	s.init()
	s.co.mu.Lock()
	defer s.co.mu.Unlock()
	n := 0
	for _, e := range s.co.entries {
		if e.waiting != nil {
			n++
		}
	}
	return n
}

// EndWindows ends every open window now, as its timer would. When it returns
// each held push was either dropped or handed to the senders.
func (s *Service) EndWindows() {
	s.init()
	ending := map[key]uint64{}
	s.co.mu.Lock()
	for k, e := range s.co.entries {
		if e.waiting != nil {
			e.timer.Stop()
			ending[k] = e.gen
		}
	}
	s.co.mu.Unlock()
	for k, gen := range ending {
		s.co.fire(k, gen, s.flush)
	}
}
