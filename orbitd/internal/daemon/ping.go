package daemon

import (
	"context"
	"time"
)

func monitorPings(ctx context.Context, interval, timeout time.Duration, ping func(context.Context) error, closeConn func()) {
	t := time.NewTicker(interval)
	defer t.Stop()
	failures := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			pingCtx, cancel := context.WithTimeout(ctx, timeout)
			err := ping(pingCtx)
			cancel()
			if err == nil {
				failures = 0
				continue
			}
			failures++
			if failures >= 2 {
				closeConn()
				return
			}
		}
	}
}
