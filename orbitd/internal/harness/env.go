package harness

import (
	"os"
	"strings"
)

var childEnvAllowlist = map[string]bool{
	"PATH": true, "HOME": true, "USER": true, "LOGNAME": true, "SHELL": true,
	"LANG": true, "TERM": true, "TMPDIR": true, "TZ": true,
	"XDG_CACHE_HOME": true, "XDG_CONFIG_HOME": true, "XDG_DATA_HOME": true,
	"NO_COLOR": true, "CI": true,
}

func sensitiveOrbitEnv(key string) bool {
	return strings.HasPrefix(key, "ORBIT_") || strings.HasPrefix(key, "ALBIREO_")
}

// SanitizedChildEnv returns the small environment shell commands and harness
// CLIs may inherit. VM control-plane credentials and provider keys stay in the
// orbitd process (or the vault) and are never implicit child-process input.
func SanitizedChildEnv(extra ...string) []string {
	out := make([]string, 0, 16+len(extra))
	for _, kv := range os.Environ() {
		key, _, ok := strings.Cut(kv, "=")
		if !ok || sensitiveOrbitEnv(key) {
			continue
		}
		if childEnvAllowlist[key] || strings.HasPrefix(key, "LC_") {
			out = append(out, kv)
		}
	}
	return append(out, extra...)
}

// ClearSensitiveEnv removes Orbit/Fusion credentials from orbitd's own
// environment after startup has copied them into memory. This prevents accidental
// inheritance by plugins or helper processes spawned outside the harness package.
func ClearSensitiveEnv() {
	for _, kv := range os.Environ() {
		key, _, ok := strings.Cut(kv, "=")
		if ok && sensitiveOrbitEnv(key) {
			_ = os.Unsetenv(key)
		}
	}
}
