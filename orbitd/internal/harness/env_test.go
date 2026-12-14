package harness

import (
	"os"
	"strings"
	"testing"
)

func TestSanitizedChildEnvStripsOrbitAndFusionSecrets(t *testing.T) {
	t.Setenv("ORBIT_VM_TOKEN", "vm-secret")
	t.Setenv("ALBIREO_VM_KEY", "gateway-secret")
	t.Setenv("OPENAI_API_KEY", "provider-secret")
	t.Setenv("PATH", "/usr/bin")
	env := SanitizedChildEnv("HARNESS_SPECIFIC=ok")
	joined := strings.Join(env, "\n")
	for _, secret := range []string{"vm-secret", "gateway-secret", "provider-secret"} {
		if strings.Contains(joined, secret) {
			t.Fatalf("secret leaked in child env: %s", joined)
		}
	}
	if !strings.Contains(joined, "PATH=/usr/bin") || !strings.Contains(joined, "HARNESS_SPECIFIC=ok") {
		t.Fatalf("allowlisted entries missing: %s", joined)
	}
}

func TestClearSensitiveEnv(t *testing.T) {
	t.Setenv("ORBIT_VM_TOKEN", "vm-secret")
	t.Setenv("ALBIREO_VM_KEY", "gateway-secret")
	t.Setenv("PATH", os.Getenv("PATH"))
	ClearSensitiveEnv()
	if os.Getenv("ORBIT_VM_TOKEN") != "" || os.Getenv("ALBIREO_VM_KEY") != "" {
		t.Fatal("sensitive environment still set")
	}
	if os.Getenv("PATH") == "" {
		t.Fatal("non-sensitive environment removed")
	}
}

func TestCLIArgsMoveLongPromptToStdinShape(t *testing.T) {
	spec := []string{"chat", "--oneshot", "--model", "{model}", "-q", "{prompt}"}
	args := cliArgsForPrompt(spec, "large prompt", "mira", true)
	joined := strings.Join(args, " ")
	if strings.Contains(joined, "large prompt") || strings.Contains(joined, " -q ") {
		t.Fatalf("long prompt or dangling flag remained in argv: %#v", args)
	}
	args = cliArgsForPrompt(spec, "small", "mira", false)
	if args[len(args)-1] != "small" {
		t.Fatalf("small prompt not passed in argv: %#v", args)
	}
}
