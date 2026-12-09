// Package harness adapts agent harnesses to Orbit's RunEvent stream.
package harness

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"

	"github.com/repath500/albireo/orbitd/internal/protocol"
)

type Info struct {
	Harness      string   `json:"harness"`
	Version      string   `json:"version"`
	Capabilities []string `json:"capabilities"`
}

type ChatTurn struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

type RunRequest struct {
	RunID       string
	ThreadID    string
	Prompt      string
	Model       string
	Workspace   string
	Search      bool
	Research    bool
	Attachments []protocol.Attachment
	Persona     string
	History     []ChatTurn
	OnUsage     func(protocol.Usage)
}

type Harness interface {
	Info() Info
	Run(ctx context.Context, req RunRequest, emit func(protocol.RunEvent)) error
	Stop(runID string)
}

type SecretGetter interface {
	Get(name string) (string, bool)
}

type CronCreateRequest struct {
	Name     string
	Schedule string
	Prompt   string
	Model    string
}

type CronCreator interface {
	CreateCron(ctx context.Context, req CronCreateRequest) (string, error)
}

func RandomID(prefix string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

func BilledTo(model string) string {
	m := strings.ToLower(model)
	switch {
	case strings.HasPrefix(m, "byok/") || strings.Contains(m, "/byok"):
		return "byok"
	case m == "mira" || strings.HasPrefix(m, "mira/") || strings.Contains(m, "/mira") || strings.Contains(m, "albireo/free"):
		return "mira"
	default:
		return "allowance"
	}
}
