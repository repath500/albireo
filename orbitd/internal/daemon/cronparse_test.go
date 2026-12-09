package daemon

import (
	"testing"
	"time"
)

func TestNextRunCronExpression(t *testing.T) {
	from := time.Date(2026, 12, 9, 10, 30, 0, 0, time.UTC)
	next, err := NextRun("0 12 * * *", from, 30)
	if err != nil {
		t.Fatal(err)
	}
	if next.Hour() != 12 || next.Minute() != 0 || !next.After(from) {
		t.Fatalf("bad next %s", next)
	}
}

func TestNextRunEveryAndHeartbeat(t *testing.T) {
	from := time.Date(2026, 12, 9, 10, 30, 0, 0, time.UTC)
	next, err := NextRun("@every 15m", from, 30)
	if err != nil {
		t.Fatal(err)
	}
	if !next.Equal(from.Add(15 * time.Minute)) {
		t.Fatalf("bad every next %s", next)
	}
	next, err = NextRun("@heartbeat", from, 45)
	if err != nil {
		t.Fatal(err)
	}
	if !next.Equal(from.Truncate(time.Minute).Add(45 * time.Minute)) {
		t.Fatalf("bad heartbeat next %s", next)
	}
}

func TestNextRunRejectsBadSchedule(t *testing.T) {
	if _, err := NextRun("not a cron", time.Now(), 30); err == nil {
		t.Fatal("expected parse error")
	}
	if _, err := NextRun("@every 10s", time.Now(), 30); err == nil {
		t.Fatal("expected minimum interval error")
	}
}
