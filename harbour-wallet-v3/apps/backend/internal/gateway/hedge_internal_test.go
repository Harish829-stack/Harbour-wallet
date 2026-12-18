package gateway

import (
	"testing"
	"time"

	"harbour/backend/internal/config"
)

// A member that degraded to a steady slowness is hedged at the healthy members' latency, not at its own p90;
// an equally slow pool adds no extra hedging; members without samples count as hedgeUnknown.
func TestHedgeDelayCappedByHealthiestMember(t *testing.T) {
	now := time.Now()
	mk := func(lat time.Duration, n int) *member {
		m := &member{win: newWindow(200, time.Minute), br: &breaker{}}
		for i := 0; i < n; i++ {
			m.win.record(now, lat, true)
		}
		return m
	}
	gcfg := config.Gateway{HedgeMin: 50 * time.Millisecond, HedgeMax: 2 * time.Second}

	slow, fast := mk(1500*time.Millisecond, 20), mk(80*time.Millisecond, 20)
	p := &Pool{gcfg: gcfg, members: []*member{slow, mk(1500*time.Millisecond, 20), fast}}
	if d := p.hedgeDelay(slow); d != 80*time.Millisecond {
		t.Fatalf("degraded member: hedge after %v, want the healthy member's 80ms", d)
	}
	if d := p.hedgeDelay(fast); d != 80*time.Millisecond {
		t.Fatalf("healthy member keeps its own p90: %v", d)
	}

	a, b := mk(900*time.Millisecond, 20), mk(900*time.Millisecond, 20)
	if d := (&Pool{gcfg: gcfg, members: []*member{a, b}}).hedgeDelay(a); d != 900*time.Millisecond {
		t.Fatalf("equally slow pool: %v, want 900ms (no extra hedging)", d)
	}

	fresh := mk(0, 0)
	if d := (&Pool{gcfg: gcfg, members: []*member{slow, fresh}}).hedgeDelay(slow); d != hedgeUnknown {
		t.Fatalf("unknown member counts as %v: got %v", hedgeUnknown, d)
	}

	blocked := &member{win: newWindow(200, time.Minute), br: &breaker{state: open, openedAt: now, cooldown: time.Hour}}
	for i := 0; i < 20; i++ {
		blocked.win.record(now, 10*time.Millisecond, true)
	}
	if d := (&Pool{gcfg: gcfg, members: []*member{slow, blocked}}).hedgeDelay(slow); d != 1500*time.Millisecond {
		t.Fatalf("a member whose breaker is open must not lower the delay: %v", d)
	}
}
