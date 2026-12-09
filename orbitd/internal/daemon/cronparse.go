package daemon

import (
	"fmt"
	"strings"
	"time"

	"github.com/robfig/cron/v3"
)

// NextRun supports standard five-field cron expressions, robfig descriptors,
// @every <duration>, and Orbit's @heartbeat alias.
func NextRun(schedule string, from time.Time, heartbeatMinutes int) (time.Time, error) {
	s := strings.TrimSpace(schedule)
	if s == "" {
		return time.Time{}, fmt.Errorf("empty schedule")
	}
	low := strings.ToLower(s)
	if low == "@heartbeat" || low == "heartbeat" {
		if heartbeatMinutes <= 0 {
			heartbeatMinutes = 30
		}
		return from.Truncate(time.Minute).Add(time.Duration(heartbeatMinutes) * time.Minute), nil
	}
	if strings.HasPrefix(low, "@every ") {
		d, err := time.ParseDuration(strings.TrimSpace(s[len("@every "):]))
		if err != nil {
			return time.Time{}, fmt.Errorf("invalid @every duration: %w", err)
		}
		if d < time.Minute {
			return time.Time{}, fmt.Errorf("@every interval must be at least one minute")
		}
		return from.Add(d), nil
	}
	sched, err := cron.ParseStandard(s)
	if err != nil {
		return time.Time{}, err
	}
	return sched.Next(from), nil
}
