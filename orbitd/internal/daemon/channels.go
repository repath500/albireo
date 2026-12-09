package daemon

import (
	"encoding/json"
	"strings"
)

func sensitiveConfigKey(key string) bool {
	k := strings.ToLower(key)
	return strings.Contains(k, "token") || strings.Contains(k, "secret") || strings.Contains(k, "password") || strings.Contains(k, "apikey") || strings.Contains(k, "api_key")
}

func vaultSecretName(channelID, key string) string {
	clean := func(s string) string {
		var b strings.Builder
		for _, r := range s {
			if r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
				b.WriteRune(r)
			} else {
				b.WriteByte('_')
			}
		}
		return b.String()
	}
	return "CHANNEL_" + clean(channelID) + "_" + clean(key)
}

func last4(value string) string {
	if len(value) <= 4 {
		return value
	}
	return value[len(value)-4:]
}

// protectChannelConfig moves top-level credential-looking string values into
// the encrypted vault and leaves only a local reference in channel config.
func (d *Daemon) protectChannelConfig(channelID string, raw json.RawMessage) (json.RawMessage, error) {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		obj = map[string]any{}
	}
	for key, value := range obj {
		s, ok := value.(string)
		if !ok || s == "" || !sensitiveConfigKey(key) {
			continue
		}
		name := vaultSecretName(channelID, key)
		if err := d.vault.Set(name, s); err != nil {
			return nil, err
		}
		obj[key] = map[string]string{"secretRef": name, "last4": last4(s)}
	}
	return json.Marshal(obj)
}

// redactChannelConfig is defense-in-depth for configs written before secretRef
// handling existed (or written directly to sqlite): credential-looking keys are
// never returned by channels.list.
func redactChannelConfig(raw json.RawMessage) json.RawMessage {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return raw
	}
	changed := false
	for key, value := range obj {
		if !sensitiveConfigKey(key) {
			continue
		}
		if m, ok := value.(map[string]any); ok {
			if _, hasRef := m["secretRef"]; hasRef {
				continue
			}
		}
		obj[key] = map[string]any{"redacted": true}
		changed = true
	}
	if !changed {
		return raw
	}
	b, err := json.Marshal(obj)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return b
}
