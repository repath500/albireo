package daemon

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/coder/websocket"
)

type DevServer struct {
	Addr   string
	server *http.Server
	ln     net.Listener
}

// ListenDev exposes the same tunnel protocol over a local WebSocket server.
// Any path is accepted so the chat UI can use either ws://host/ or the relay's
// /api/orbit/tunnel shape during development.
func ListenDev(d *Daemon, addr string) (*DevServer, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		d.ServeConn(r.Context(), c)
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	ds := &DevServer{Addr: ln.Addr().String(), server: srv, ln: ln}
	go func() { _ = srv.Serve(ln) }()
	return ds, nil
}

func (d *DevServer) Close(ctx context.Context) error { return d.server.Shutdown(ctx) }

func controlWSURL(control string) (string, error) {
	if control == "" {
		return "", fmt.Errorf("ORBIT_CONTROL_URL is empty")
	}
	u, err := url.Parse(control)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "wss", "ws":
	default:
		return "", fmt.Errorf("unsupported control URL scheme %q", u.Scheme)
	}
	if u.Path == "" || u.Path == "/" {
		u.Path = "/api/orbit/agent"
	}
	return u.String(), nil
}

// RunTunnelClient dials the control-plane relay and reconnects with exponential
// backoff. Only one outbound connection is ever active for a VM.
func RunTunnelClient(ctx context.Context, d *Daemon, controlURL, token string) error {
	if token == "" {
		return fmt.Errorf("ORBIT_VM_TOKEN is empty")
	}
	wsURL, err := controlWSURL(controlURL)
	if err != nil {
		return err
	}
	backoff := time.Second
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		h := http.Header{}
		h.Set("Authorization", "Bearer "+token)
		conn, resp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: h})
		if err != nil {
			status := ""
			if resp != nil {
				status = resp.Status
			}
			d.log.Printf("orbit tunnel dial failed %s: %v", status, err)
		} else {
			d.log.Printf("orbit tunnel connected")
			backoff = time.Second
			d.ServeConn(ctx, conn)
			if ctx.Err() != nil {
				return ctx.Err()
			}
			d.log.Printf("orbit tunnel disconnected; reconnecting")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
		backoff *= 2
		if backoff > 30*time.Second {
			backoff = 30 * time.Second
		}
	}
}

func IsLocalListen(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}
