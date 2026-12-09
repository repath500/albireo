//go:build linux

package daemon

import (
	"os"
	"strconv"
	"strings"
	"time"
)

func readStatus() (float64, int) {
	return linuxCPU(), linuxRAM()
}

func linuxRAM() int {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	vals := map[string]int{}
	for _, line := range strings.Split(string(b), "\n") {
		parts := strings.Fields(line)
		if len(parts) >= 2 {
			n, _ := strconv.Atoi(parts[1])
			vals[strings.TrimSuffix(parts[0], ":")] = n
		}
	}
	used := vals["MemTotal"] - vals["MemAvailable"]
	return used / 1024
}

func procStat() (idle, total uint64) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return
	}
	fields := strings.Fields(strings.Split(string(b), "\n")[0])
	if len(fields) < 5 || fields[0] != "cpu" {
		return
	}
	for i, f := range fields[1:] {
		v, _ := strconv.ParseUint(f, 10, 64)
		total += v
		if i == 3 || i == 4 {
			idle += v
		}
	}
	return
}

func linuxCPU() float64 {
	aIdle, aTotal := procStat()
	time.Sleep(80 * time.Millisecond)
	bIdle, bTotal := procStat()
	if bTotal <= aTotal {
		return 0
	}
	used := float64((bTotal-aTotal)-(bIdle-aIdle)) / float64(bTotal-aTotal) * 100
	if used < 0 {
		return 0
	}
	if used > 100 {
		return 100
	}
	return float64(int(used*10)) / 10
}
