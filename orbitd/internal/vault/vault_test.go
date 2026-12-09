package vault

import (
	"os"
	"path/filepath"
	"testing"
)

func TestVaultRoundTripAndMetadataOnly(t *testing.T) {
	dir := t.TempDir()
	v, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := v.Set("EXA_API_KEY", "exa-secret-1234567890abcd"); err != nil {
		t.Fatal(err)
	}
	got, ok := v.Get("EXA_API_KEY")
	if !ok || got != "exa-secret-1234567890abcd" {
		t.Fatalf("bad get %q %v", got, ok)
	}
	list := v.List()
	if len(list) != 1 || list[0].Name != "EXA_API_KEY" || list[0].Last4 != "abcd" {
		t.Fatalf("bad metadata: %#v", list)
	}
	b, err := os.ReadFile(filepath.Join(dir, "secrets.vault"))
	if err != nil {
		t.Fatal(err)
	}
	if string(b) == "" || contains(string(b), "exa-secret") {
		t.Fatal("plaintext secret present in vault file")
	}

	v2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	got, ok = v2.Get("EXA_API_KEY")
	if !ok || got != "exa-secret-1234567890abcd" {
		t.Fatal("reopen failed")
	}
	if err := v2.Delete("EXA_API_KEY"); err != nil {
		t.Fatal(err)
	}
	if len(v2.List()) != 0 {
		t.Fatal("delete failed")
	}
}

func TestRejectsBadNames(t *testing.T) {
	v, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := v.Set("bad/name", "x"); err == nil {
		t.Fatal("expected invalid name error")
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
