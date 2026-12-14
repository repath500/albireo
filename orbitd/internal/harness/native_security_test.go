package harness

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSecureJoinRejectsOrbitStatePaths(t *testing.T) {
	root := t.TempDir()
	for _, p := range []string{".orbit", "/.orbit/secrets.vault", "nested/.orbit/key", "/workspace/.orbit/orbit.db"} {
		if _, err := secureJoin(root, p); err == nil || !strings.Contains(err.Error(), ".orbit") {
			t.Fatalf("expected .orbit rejection for %q, got %v", p, err)
		}
	}
}

func TestShellExecDoesNotInheritSensitiveEnvironment(t *testing.T) {
	t.Setenv("ORBIT_VM_TOKEN", "vm-secret")
	t.Setenv("ALBIREO_VM_KEY", "gateway-secret")
	n := NewNative("", "", t.TempDir(), nil, nil)
	out, ok := n.toolShell(t.Context(), n.Workspace, map[string]any{"cmd": "printf '%s|%s' \"$ORBIT_VM_TOKEN\" \"$ALBIREO_VM_KEY\"", "timeoutSeconds": 2})
	if !ok {
		t.Fatalf("shell failed: %s", out)
	}
	if strings.Contains(out, "vm-secret") || strings.Contains(out, "gateway-secret") {
		t.Fatalf("secret leaked to shell: %s", out)
	}
	if !strings.Contains(out, `"stdout":"|"`) {
		t.Fatalf("unexpected shell output: %s", out)
	}
}

func TestSecureJoinRejectsOrbitStateSymlink(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".orbit"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, ".orbit"), filepath.Join(root, "state-link")); err != nil {
		t.Fatal(err)
	}
	if _, err := secureJoin(root, "state-link/vault.key"); err == nil {
		t.Fatal("expected .orbit symlink rejection")
	}
}

func TestFSReadRejectsOrbitStateEvenWhenPresent(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".orbit"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".orbit", "vault.key"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	n := NewNative("", "", root, nil, nil)
	out, ok := n.toolFSRead(root, map[string]any{"path": "/.orbit/vault.key"})
	if ok || strings.Contains(out, "secret") {
		t.Fatalf("vault file readable through fs tool ok=%v out=%q", ok, out)
	}
}
