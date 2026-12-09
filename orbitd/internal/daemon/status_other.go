//go:build !linux

package daemon

import "runtime"

func readStatus() (float64, int) {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return 0, int(m.Alloc / 1024 / 1024)
}
