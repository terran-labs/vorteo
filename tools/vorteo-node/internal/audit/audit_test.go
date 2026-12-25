package audit_test

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/audit"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
)

func setupAuditStore(t *testing.T) *identity.Store {
	t.Helper()
	store, err := identity.Init(filepath.Join(t.TempDir(), "state"), identity.Config{
		Name:      "audit-test",
		Profile:   protocol.ProfileFullUser,
		AuditMode: protocol.AuditModeBuffered,
	})
	if err != nil {
		t.Fatal(err)
	}
	return store
}

func TestAuditRawRecordCloseGuardAndCrashRecovery(t *testing.T) {
	store := setupAuditStore(t)
	audDir := store.Path("audit")
	l, err := audit.Open(audDir, store.Config().NodeID, store.FP, store.Key, protocol.AuditModeBuffered)
	if err != nil {
		t.Fatal(err)
	}

	rc1, err := l.Append(audit.Event{
		Action:   "exec.submit",
		Decision: "allowed",
		Metadata: map[string]string{"b": "2", "a": "1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if rc1.RawRecord == "" {
		t.Fatal("expected RawRecord populated on Append")
	}
	// Verify ECDSA directly over RawRecord (exactly how a JS/Node.js Host witness verifies it).
	h := sha256.New()
	h.Write([]byte("vorteo-node-audit-v1\x00"))
	h.Write([]byte(rc1.RawRecord))
	if !ecdsa.VerifyASN1(&store.Key.PublicKey, h.Sum(nil), rc1.Signature) {
		t.Fatal("direct ECDSA verification over RawRecord failed")
	}
	// Verify chain ID derived purely from RawRecord + base64(Signature) matches rc1.ID().
	wireReceipt := fmt.Sprintf(`{"record":%s,"sig":"%s"}`, rc1.RawRecord, base64.StdEncoding.EncodeToString(rc1.Signature))
	sum := sha256.Sum256([]byte(wireReceipt))
	if hex.EncodeToString(sum[:]) != rc1.ID() {
		t.Fatalf("wire ID mismatch: got %s want %s", hex.EncodeToString(sum[:]), rc1.ID())
	}

	// Save head.json snapshot at seq=1, then append seq=2 and restore stale seq=1 head.json
	// to simulate a crash right after events.jsonl fsync and before head.json update.
	headAt1, err := os.ReadFile(filepath.Join(audDir, "head.json"))
	if err != nil {
		t.Fatal(err)
	}
	rc2, err := l.Append(audit.Event{Action: "exec.exit", Decision: "allowed"})
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}

	// Append after Close must return error, never panic.
	if _, err := l.Append(audit.Event{Action: "after.close", Decision: "info"}); err == nil || !strings.Contains(err.Error(), "closed") {
		t.Fatalf("expected closed error after Close(), got %v", err)
	}

	// Simulate 1-step forward crash: head.json is at seq=1 while events.jsonl has valid seq=2.
	if err := os.WriteFile(filepath.Join(audDir, "head.json"), headAt1, 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := audit.Open(audDir, store.Config().NodeID, store.FP, store.Key, protocol.AuditModeBuffered)
	if err != nil {
		t.Fatalf("expected 1-step forward crash recovery to succeed, got: %v", err)
	}
	seq, headID := recovered.Head()
	if seq != 2 || headID != rc2.ID() {
		t.Fatalf("unexpected recovered head: seq=%d id=%s want seq=2 id=%s", seq, headID, rc2.ID())
	}
	// ReadRange must also populate RawRecord.
	events, err := recovered.ReadRange(0, 10)
	if err != nil || len(events) != 2 || events[0].RawRecord == "" || events[1].RawRecord == "" {
		t.Fatalf("unexpected ReadRange result: len=%d err=%v", len(events), err)
	}
	// Append seq=3 and verify a 2-step gap (head.json back at seq=1) is REJECTED!
	if _, err := recovered.Append(audit.Event{Action: "exec.three", Decision: "allowed"}); err != nil {
		t.Fatal(err)
	}
	_ = recovered.Close()

	// Offline audit.VerifyFiles must pass on the recovered chain.
	if last, err := audit.VerifyFiles(store.Path("node.crt"), filepath.Join(audDir, "events.jsonl"), filepath.Join(audDir, "head.json")); err != nil || last.Record.Sequence != 3 {
		t.Fatalf("VerifyFiles failed: seq=%d err=%v", last.Record.Sequence, err)
	}

	// Restore seq=1 head.json against 3-record log -> 2-step gap must be rejected!
	if err := os.WriteFile(filepath.Join(audDir, "head.json"), headAt1, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := audit.Open(audDir, store.Config().NodeID, store.FP, store.Key, protocol.AuditModeBuffered); err == nil {
		t.Fatal("expected 2-step checkpoint gap to be rejected")
	}
}

func TestAuditConcurrentAppendReadRangeAndOrderedWitness(t *testing.T) {
	store := setupAuditStore(t)
	l, err := audit.Open(store.Path("audit"), store.Config().NodeID, store.FP, store.Key, protocol.AuditModeBuffered)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()

	var witnessMu sync.Mutex
	var lastSeq uint64
	l.RegisterWitness("ordered", func(rc audit.Receipt) error {
		witnessMu.Lock()
		defer witnessMu.Unlock()
		if rc.Record.Sequence != lastSeq+1 {
			t.Errorf("out-of-order witness delivery: got seq %d after %d", rc.Record.Sequence, lastSeq)
		}
		if rc.RawRecord == "" {
			t.Errorf("missing RawRecord on witnessed seq %d", rc.Record.Sequence)
		}
		lastSeq = rc.Record.Sequence
		return nil
	})

	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				if _, err := l.Append(audit.Event{
					Action:   "concurrent.test",
					Decision: "allowed",
					JobID:    fmt.Sprintf("g%d-%d", id, i),
				}); err != nil {
					t.Errorf("Append error: %v", err)
				}
			}
		}(g)
	}
	// Concurrent readers calling ReadRange while appends are happening.
	for r := 0; r < 2; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 30; i++ {
				if _, err := l.ReadRange(0, 100); err != nil {
					t.Errorf("ReadRange error under concurrency: %v", err)
				}
			}
		}()
	}
	wg.Wait()

	if lastSeq != 60 {
		t.Fatalf("expected 60 ordered witnessed events, got %d", lastSeq)
	}
}

// Nodes up to 26.12.25-beta.27 signed text cut inside a character as an escape, then refused
// their own log at the next start. Such a log must open, and one byte of difference must not.
func TestAuditOpensLogWithTextCutInsideACharacter(t *testing.T) {
	store := setupAuditStore(t)
	dir := store.Path("audit")
	open := func() (*audit.Logger, error) {
		return audit.Open(dir, store.Config().NodeID, store.FP, store.Key, protocol.AuditModeBuffered)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	sum := func(b []byte) []byte { s := sha256.Sum256(b); return s[:] }
	var log, head []byte
	prev := ""
	for seq, summary := range []string{`echo \ufffd...`, `echo \\ufffd \ufffd...`} {
		raw := fmt.Sprintf(`{"seq":%d,"prev":"%s","bootId":"b","nodeId":"n","nodeFp":"f","ts":1,"event":{"action":"exec.submit","decision":"allowed","commandSummary":"%s"}}`, seq+1, prev, summary)
		sig, err := ecdsa.SignASN1(rand.Reader, store.Key, sum([]byte("vorteo-node-audit-v1\x00"+raw)))
		if err != nil {
			t.Fatal(err)
		}
		head = []byte(fmt.Sprintf(`{"record":%s,"sig":"%s"}`, raw, base64.StdEncoding.EncodeToString(sig)))
		prev = hex.EncodeToString(sum(head))
		log = append(append(log, head...), '\n')
	}
	logPath, headPath := filepath.Join(dir, "events.jsonl"), filepath.Join(dir, "head.json")
	write := func(log []byte) {
		t.Helper()
		if err := errors.Join(os.WriteFile(logPath, log, 0600), os.WriteFile(headPath, head, 0600)); err != nil {
			t.Fatal(err)
		}
	}

	for _, change := range [][2]string{{`\ufffd...`, "\uFFFD..."}, {`\ufffd...`, `\ufffe...`}, {`"allowed"`, `"denied"`}} {
		write(bytes.Replace(log, []byte(change[0]), []byte(change[1]), 1))
		if l, err := open(); err == nil {
			l.Close()
			t.Fatalf("a log with %q changed to %q was accepted", change[0], change[1])
		}
	}

	// Stopped between storing the last record and moving the checkpoint off the first one.
	lines := bytes.SplitAfter(log, []byte("\n"))
	last := head
	head = lines[0]
	write(log)
	if l, err := open(); err != nil {
		t.Fatalf("one-step recovery was refused: %v", err)
	} else {
		l.Close()
	}
	head = last

	write(log)
	l, err := open()
	if err != nil {
		t.Fatalf("an untouched log was refused: %v", err)
	}
	if _, id := l.Head(); id != prev {
		t.Fatalf("head = %s, want the hash of the stored line %s", id, prev)
	}
	if _, err := l.Append(audit.Event{Action: "exec.submit", Decision: "allowed", CommandSummary: "echo é"[:6] + "..."}); err != nil {
		t.Fatal(err)
	}
	// What a Host verifies: the signature over the exact record bytes it is sent.
	events, err := l.ReadRange(0, 10)
	if err != nil || len(events) != 3 {
		t.Fatalf("ReadRange = %d records, %v", len(events), err)
	}
	for _, rc := range events {
		if !ecdsa.VerifyASN1(&store.Key.PublicKey, sum([]byte("vorteo-node-audit-v1\x00"+rc.RawRecord)), rc.Signature) {
			t.Fatalf("record %d does not verify over its raw bytes", rc.Record.Sequence)
		}
	}
	l.Close()
	if l, err = open(); err != nil {
		t.Fatalf("the Node refused a record it had just written: %v", err)
	}
	l.Close()
	if last, err := audit.VerifyFiles(store.Path("node.crt"), logPath, headPath); err != nil || last.Record.Sequence != 3 {
		t.Fatalf("VerifyFiles = %d, %v", last.Record.Sequence, err)
	}
}
