package daemon

import (
	"context"
	"encoding/json"
	"strconv"
)

func defaultSettings() Settings {
	return Settings{DefaultModel: "mira", CronModel: "mira", HeartbeatMinutes: 30}
}

func (d *Daemon) GetSettings(ctx context.Context) (Settings, error) {
	out := defaultSettings()
	vals, err := d.store.Settings(ctx)
	if err != nil {
		return out, err
	}
	if v := vals["defaultModel"]; v != "" {
		out.DefaultModel = v
	}
	if v := vals["cronModel"]; v != "" {
		out.CronModel = v
	}
	if v := vals["persona"]; v != "" {
		out.Persona = v
	}
	if v := vals["heartbeatMinutes"]; v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			out.HeartbeatMinutes = n
		}
	}
	return out, nil
}

func (d *Daemon) SaveSettings(ctx context.Context, s Settings) error {
	if s.DefaultModel == "" {
		s.DefaultModel = "mira"
	}
	if s.CronModel == "" {
		s.CronModel = "mira"
	}
	if s.HeartbeatMinutes <= 0 {
		s.HeartbeatMinutes = 30
	}
	vals := map[string]string{
		"defaultModel":     s.DefaultModel,
		"cronModel":        s.CronModel,
		"heartbeatMinutes": strconv.Itoa(s.HeartbeatMinutes),
		"persona":          s.Persona,
	}
	for k, v := range vals {
		if err := d.store.SetSetting(ctx, k, v); err != nil {
			return err
		}
	}
	return nil
}

func decodeSettingsPatch(params json.RawMessage, current Settings) Settings {
	var patch struct {
		DefaultModel     *string `json:"defaultModel"`
		CronModel        *string `json:"cronModel"`
		HeartbeatMinutes *int    `json:"heartbeatMinutes"`
		Persona          *string `json:"persona"`
	}
	_ = json.Unmarshal(params, &patch)
	out := current
	if patch.DefaultModel != nil {
		out.DefaultModel = *patch.DefaultModel
	}
	if patch.CronModel != nil {
		out.CronModel = *patch.CronModel
	}
	if patch.HeartbeatMinutes != nil && *patch.HeartbeatMinutes > 0 {
		out.HeartbeatMinutes = *patch.HeartbeatMinutes
	}
	if patch.Persona != nil {
		out.Persona = *patch.Persona
	}
	return out
}
