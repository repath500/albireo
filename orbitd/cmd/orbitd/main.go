package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/repath500/albireo/orbitd/internal/daemon"
	"github.com/repath500/albireo/orbitd/internal/harness"
	"github.com/repath500/albireo/orbitd/internal/store"
	"github.com/repath500/albireo/orbitd/internal/vault"
)

func main() {
	var (
		dev         = flag.Bool("dev", false, "run a local WebSocket tunnel server instead of dialing the control plane")
		listen      = flag.String("listen", ":8787", "dev listen address")
		fakeLLM     = flag.Bool("fake-llm", false, "use deterministic scripted events; no Fusion key or Worker required")
		workspace   = flag.String("workspace", envOr("ORBIT_WORKSPACE", "/workspace"), "workspace root")
		harnessName = flag.String("harness", envOr("ORBIT_HARNESS", "native"), "native, hermes, openclaw, goose, opencode, pi or fx")
		control     = flag.String("control-url", envOr("ORBIT_CONTROL_URL", ""), "control plane base URL")
		token       = flag.String("vm-token", envOr("ORBIT_VM_TOKEN", ""), "VM agent token")
		stateDir    = flag.String("state-dir", envOr("ORBIT_STATE_DIR", ""), "orbitd state directory (default /var/lib/orbitd outside --dev)")
	)
	flag.Parse()
	workspaceFlagSet := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "workspace" {
			workspaceFlagSet = true
		}
	})
	if *dev && !workspaceFlagSet && os.Getenv("ORBIT_WORKSPACE") == "" {
		*workspace = ".orbit-dev-workspace"
	}
	log.SetOutput(os.Stderr)
	log.SetPrefix("[orbitd] ")

	if err := os.MkdirAll(*workspace, 0o755); err != nil {
		fatal("create workspace", err)
	}
	orbitDir := *stateDir
	if orbitDir == "" {
		if *dev {
			orbitDir = filepath.Join(*workspace, ".orbit")
		} else {
			orbitDir = "/var/lib/orbitd"
		}
	}
	if err := os.MkdirAll(orbitDir, 0o700); err != nil {
		fatal("create state directory", err)
	}
	_ = os.Chmod(orbitDir, 0o700)
	st, err := store.Open(filepath.Join(orbitDir, "orbit.db"))
	if err != nil {
		fatal("open store", err)
	}
	defer st.Close()
	v, err := vault.Open(orbitDir)
	if err != nil {
		fatal("open vault", err)
	}

	var h harness.Harness
	name := strings.ToLower(*harnessName)
	if *fakeLLM {
		h = &harness.FakeHarness{}
	} else if name == "native" {
		h = harness.NewNative(envOr("ALBIREO_BASE_URL", ""), envOr("ALBIREO_VM_KEY", ""), *workspace, v, nil)
	} else {
		h, err = harness.NewCLI(name)
		if err != nil {
			fatal("configure harness", err)
		}
	}
	// Startup configuration has been copied into the selected harness and local
	// variables. Remove credentials from the process environment before any child
	// process can inherit them.
	harness.ClearSensitiveEnv()

	// The native harness needs the daemon as its cron creator, while the daemon
	// needs a harness at construction time. Bind the cron creator after New.
	d, err := daemon.New(daemon.Config{Workspace: *workspace, Store: st, Vault: v, Harness: h, Logger: log.Default()})
	if err != nil {
		fatal("create daemon", err)
	}
	if nh, ok := h.(*harness.Native); ok {
		nh.Crons = d
	}
	defer d.Close()
	d.StartCron()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go d.StatusLoop(ctx)

	if *dev {
		srv, err := daemon.ListenDev(d, *listen)
		if err != nil {
			fatal("listen", err)
		}
		log.Printf("dev tunnel listening on ws://%s (healthz http://%s/healthz)", srv.Addr, srv.Addr)
		if !daemon.IsLocalListen(*listen) {
			log.Printf("warning: dev tunnel has no authentication and is listening beyond loopback")
		}
		<-ctx.Done()
		_ = srv.Close(context.Background())
		return
	}
	if *control == "" {
		fatal("configuration", fmt.Errorf("--control-url or ORBIT_CONTROL_URL is required outside --dev"))
	}
	if *token == "" {
		fatal("configuration", fmt.Errorf("--vm-token or ORBIT_VM_TOKEN is required outside --dev"))
	}
	if err := daemon.RunTunnelClient(ctx, d, *control, *token); err != nil && ctx.Err() == nil {
		fatal("tunnel", err)
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func fatal(what string, err error) {
	log.Fatalf("%s: %v", what, err)
}
