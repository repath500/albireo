package daemon

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestMonitorPingsClosesAfterTwoConsecutiveFailures(t *testing.T) {
	calls := atomic.Int32{}
	closed := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go monitorPings(ctx, time.Millisecond, time.Millisecond, func(context.Context) error {
		calls.Add(1)
		return errors.New("ping failed")
	}, func() { close(closed) })
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("connection was not closed after consecutive ping failures")
	}
	if calls.Load() < 2 {
		t.Fatalf("expected at least two pings, got %d", calls.Load())
	}
}

func TestMonitorPingsSuccessResetsFailureCount(t *testing.T) {
	calls := atomic.Int32{}
	closed := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go monitorPings(ctx, time.Millisecond, time.Millisecond, func(context.Context) error {
		// fail, succeed, fail: no two-in-a-row sequence occurs before cancel.
		if calls.Add(1)%2 == 1 {
			return errors.New("ping failed")
		}
		return nil
	}, func() { close(closed) })
	time.Sleep(8 * time.Millisecond)
	cancel()
	select {
	case <-closed:
		t.Fatal("closed despite alternating successful pings")
	case <-time.After(20 * time.Millisecond):
	}
}
