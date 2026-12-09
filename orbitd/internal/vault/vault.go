// Package vault implements the VM-local encrypted secrets vault. Secret values
// are encrypted at rest with AES-GCM and RPC never returns more than name+last4.
package vault

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

type Metadata struct {
	Name  string `json:"name"`
	Last4 string `json:"last4"`
}

type fileFormat struct {
	Version int    `json:"version"`
	Nonce   string `json:"nonce"`
	Data    string `json:"data"`
}

type Vault struct {
	mu      sync.Mutex
	path    string
	keyPath string
	key     []byte
	secrets map[string]string
}

func Open(dir string) (*Vault, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	v := &Vault{
		path:    filepath.Join(dir, "secrets.vault"),
		keyPath: filepath.Join(dir, "vault.key"),
		secrets: map[string]string{},
	}
	if err := v.loadKey(); err != nil {
		return nil, err
	}
	if err := v.load(); err != nil {
		return nil, err
	}
	return v, nil
}

func (v *Vault) loadKey() error {
	b, err := os.ReadFile(v.keyPath)
	if err == nil {
		_ = os.Chmod(v.keyPath, 0o600)
		key, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b)))
		if decErr == nil && len(key) == 32 {
			v.key = key
			return nil
		}
		return errors.New("invalid vault key")
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return err
	}
	if err := os.WriteFile(v.keyPath, []byte(base64.StdEncoding.EncodeToString(key)+"\n"), 0o600); err != nil {
		return err
	}
	v.key = key
	return nil
}

func (v *Vault) load() error {
	b, err := os.ReadFile(v.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var f fileFormat
	if err := json.Unmarshal(b, &f); err != nil {
		return fmt.Errorf("decode vault envelope: %w", err)
	}
	nonce, err := base64.StdEncoding.DecodeString(f.Nonce)
	if err != nil {
		return err
	}
	ct, err := base64.StdEncoding.DecodeString(f.Data)
	if err != nil {
		return err
	}
	aead, err := cipher.NewGCM(mustAES(v.key))
	if err != nil {
		return err
	}
	plain, err := aead.Open(nil, nonce, ct, []byte("orbitd-vault-v1"))
	if err != nil {
		return fmt.Errorf("decrypt vault: %w", err)
	}
	return json.Unmarshal(plain, &v.secrets)
}

func mustAES(key []byte) cipher.Block {
	b, err := aes.NewCipher(key)
	if err != nil {
		panic(err)
	}
	return b
}

func (v *Vault) saveLocked() error {
	plain, err := json.Marshal(v.secrets)
	if err != nil {
		return err
	}
	aead, err := cipher.NewGCM(mustAES(v.key))
	if err != nil {
		return err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return err
	}
	ct := aead.Seal(nil, nonce, plain, []byte("orbitd-vault-v1"))
	f := fileFormat{Version: 1, Nonce: base64.StdEncoding.EncodeToString(nonce), Data: base64.StdEncoding.EncodeToString(ct)}
	b, err := json.Marshal(f)
	if err != nil {
		return err
	}
	tmp := v.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, v.path)
}

func validName(name string) bool {
	if len(name) == 0 || len(name) > 128 {
		return false
	}
	for _, r := range name {
		if !(r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-' || r == '.') {
			return false
		}
	}
	return true
}

func (v *Vault) Set(name, value string) error {
	if !validName(name) {
		return errors.New("invalid secret name")
	}
	if value == "" {
		return errors.New("secret value is empty")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	v.secrets[name] = value
	return v.saveLocked()
}

func (v *Vault) Delete(name string) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if _, ok := v.secrets[name]; !ok {
		return os.ErrNotExist
	}
	delete(v.secrets, name)
	return v.saveLocked()
}

func (v *Vault) Get(name string) (string, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	x, ok := v.secrets[name]
	return x, ok
}

func (v *Vault) List() []Metadata {
	v.mu.Lock()
	defer v.mu.Unlock()
	out := make([]Metadata, 0, len(v.secrets))
	for name, value := range v.secrets {
		last := value
		if len(last) > 4 {
			last = last[len(last)-4:]
		}
		out = append(out, Metadata{Name: name, Last4: last})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}
