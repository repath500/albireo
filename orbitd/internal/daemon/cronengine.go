package daemon

import (
	"context"
	"time"

	"github.com/repath500/albireo/orbitd/internal/harness"
	"github.com/repath500/albireo/orbitd/internal/protocol"
	"github.com/repath500/albireo/orbitd/internal/store"
)

type ChannelDeliverer interface {
	Deliver(ctx context.Context, channel string, threadID string, text string) error
}

type noopDeliverer struct{}

func (noopDeliverer) Deliver(context.Context, string, string, string) error { return nil }

type CronEngine struct {
	d         *Daemon
	deliverer ChannelDeliverer
	stop      chan struct{}
	stopped   chan struct{}
	running   bool
}

func NewCronEngine(d *Daemon) *CronEngine {
	return &CronEngine{d: d, deliverer: noopDeliverer{}}
}

func (e *CronEngine) SetDeliverer(del ChannelDeliverer) {
	if del != nil {
		e.deliverer = del
	}
}

func (e *CronEngine) Start() {
	e.d.mu.Lock()
	if e.running {
		e.d.mu.Unlock()
		return
	}
	e.running = true
	e.stop = make(chan struct{})
	e.stopped = make(chan struct{})
	e.d.mu.Unlock()
	go e.loop()
}

func (e *CronEngine) Stop() {
	e.d.mu.Lock()
	if !e.running {
		e.d.mu.Unlock()
		return
	}
	close(e.stop)
	stopped := e.stopped
	e.d.mu.Unlock()
	<-stopped
}

func (e *CronEngine) loop() {
	defer func() {
		e.d.mu.Lock()
		e.running = false
		e.d.mu.Unlock()
		close(e.stopped)
	}()
	t := time.NewTicker(20 * time.Second)
	defer t.Stop()
	for {
		e.runDue()
		select {
		case <-e.stop:
			return
		case <-t.C:
		}
	}
}

func (e *CronEngine) runDue() {
	ctx := context.Background()
	settings, err := e.d.GetSettings(ctx)
	if err != nil {
		return
	}
	due, err := e.d.store.DueCrons(ctx, time.Now().UnixMilli())
	if err != nil {
		e.d.log.Printf("list due crons: %v", err)
		return
	}
	for _, job := range due {
		next, err := NextRun(job.Schedule, time.Now(), settings.HeartbeatMinutes)
		nextMs := int64(0)
		if err == nil {
			nextMs = next.UnixMilli()
		} else {
			e.d.log.Printf("cron %s schedule: %v", job.ID, err)
		}
		_ = e.d.store.MarkCronRun(ctx, job.ID, time.Now().UnixMilli(), nextMs)
		go e.RunJob(job)
	}
}

func (e *CronEngine) RunJob(job store.CronJob) string {
	title := "Cron: " + job.Name
	thread, err := e.d.store.CreateThread(context.Background(), harness.RandomID("thread"), title)
	if err != nil {
		e.d.log.Printf("create cron thread: %v", err)
		return ""
	}
	model := job.Model
	if model == "" {
		settings, _ := e.d.GetSettings(context.Background())
		model = settings.CronModel
	}
	// Record a cron.trigger frame as the first item in the thread log, then use
	// the same run pipeline as interactive chat.
	e.d.persistFrame(thread.ID, "", cronTriggerFrame(job))
	user := protocol.Frame{Type: protocol.FrameChatSend, ThreadID: thread.ID, Text: job.Prompt, Model: model}
	e.d.persistFrame(thread.ID, "", user)
	runID := e.d.runPrompt(thread.ID, job.Prompt, model, nil, nil, nil, "cron")
	if job.Channel != "" {
		reply := ""
		history := e.d.threadHistory(thread.ID)
		for i := len(history) - 1; i >= 0; i-- {
			if history[i].Role == "assistant" {
				reply = history[i].Text
				break
			}
		}
		if reply == "" {
			reply = "Cron run finished without an assistant reply."
		}
		if err := e.deliverer.Deliver(context.Background(), job.Channel, thread.ID, reply); err != nil && e.d.log != nil {
			e.d.log.Printf("deliver cron %s to %s: %v", job.ID, job.Channel, err)
		}
	}
	return runID
}

func cronTriggerFrame(job store.CronJob) protocol.Frame {
	return protocol.Frame{Type: "cron.trigger", CronID: job.ID, Name: job.Name}
}
