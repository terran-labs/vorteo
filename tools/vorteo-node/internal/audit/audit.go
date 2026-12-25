// Package audit implements monotonic, ECDSA-signed, hash-chained audit logging
// with live external witnessing and offline chain verification.
package audit

import (
	"bufio"
	"bytes"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
)

// Event describes a single audited action on a Node.
// Never store raw secrets, tokens, or raw file payloads here.
type Event struct {
	Action         string            `json:"action"`
	Decision       string            `json:"decision"` // "allowed" | "denied" | "error" | "info"
	Reason         string            `json:"reason,omitempty"`
	HostID         string            `json:"hostId,omitempty"`
	Tenant         string            `json:"tenant,omitempty"`
	WorkspaceID    string            `json:"workspaceId,omitempty"`
	AgentID        string            `json:"agentId,omitempty"`
	ThreadID       string            `json:"threadId,omitempty"`
	RequestID      string            `json:"requestId,omitempty"`
	JobID          string            `json:"jobId,omitempty"`
	TransferID     string            `json:"transferId,omitempty"`
	Path           string            `json:"path,omitempty"`
	FileID         string            `json:"fileId,omitempty"`
	ExecutableHash string            `json:"executableHash,omitempty"`
	CommandSummary string            `json:"commandSummary,omitempty"`
	ExitCode       *int              `json:"exitCode,omitempty"`
	Bytes          int64             `json:"bytes,omitempty"`
	SHA256         string            `json:"sha256,omitempty"`
	Metadata       map[string]string `json:"metadata,omitempty"`
}

// Record is the hash-chained body signed by the Node's ECDSA P-256 key.
type Record struct {
	Sequence    uint64 `json:"seq"`
	Previous    string `json:"prev"`
	BootID      string `json:"bootId"`
	NodeID      string `json:"nodeId"`
	NodeFP      string `json:"nodeFp"`
	TimestampNs int64  `json:"ts"`
	Event       Event  `json:"event"`
}

// Receipt pairs a Record with its ASN.1 ECDSA signature and canonical raw UTF-8 JSON bytes
// of Record so JS/Node.js witnesses can verify signatures and chain IDs without float64 precision loss.
type Receipt struct {
	Record    Record `json:"record"`
	Signature []byte `json:"sig"`
	RawRecord string `json:"rawRecord,omitempty"`
}

// canonicalReceipt is the canonical on-disk and hash-chained wire form of Receipt
// (excluding the derived RawRecord helper field).
type canonicalReceipt struct {
	Record    Record `json:"record"`
	Signature []byte `json:"sig"`
}

func marshalCanonical(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

// Older Nodes signed and stored text cut inside a multi-byte character as the escape \ufffd,
// but reading it back gives the character itself. cutEscape is that escape, and cutCharacter
// is what a re-encoded record holds in its place.
const (
	cutEscape    = `\ufffd`
	cutCharacter = "\uFFFD"
)

// plainCutCharacters replaces each cutEscape in JSON text with the character it stands for,
// leaving an escaped backslash that happens to precede the same letters alone.
func plainCutCharacters(raw string) string {
	if !strings.Contains(raw, cutEscape) {
		return raw
	}
	var out strings.Builder
	for i := 0; i < len(raw); {
		switch {
		case raw[i] != '\\' || i+1 == len(raw):
			out.WriteByte(raw[i])
			i++
		case strings.HasPrefix(raw[i:], cutEscape):
			out.WriteString(cutCharacter)
			i += len(cutEscape)
		default:
			out.WriteString(raw[i : i+2])
			i += 2
		}
	}
	return out.String()
}

// parseReceipt reads one stored line, keeping the exact record bytes that were signed.
func parseReceipt(line []byte) (Receipt, error) {
	var rc Receipt
	if err := json.Unmarshal(line, &rc); err != nil {
		return Receipt{}, err
	}
	rc.RawRecord = string(marshalCanonical(rc.Record))
	const start = `{"record":`
	if end := bytes.LastIndex(line, []byte(`,"sig":"`)); bytes.HasPrefix(line, []byte(start)) && end >= len(start) {
		rc.RawRecord = string(line[len(start):end])
	}
	return rc, nil
}

// signedRecord returns the exact bytes the signature and the chain cover.
func (rc Receipt) signedRecord() []byte {
	if rc.RawRecord != "" {
		return []byte(rc.RawRecord)
	}
	return marshalCanonical(rc.Record)
}

// storedLine returns the receipt as it is stored and hash-chained.
func (rc Receipt) storedLine() []byte {
	var out bytes.Buffer
	out.WriteString(`{"record":`)
	out.Write(rc.signedRecord())
	out.WriteString(`,"sig":`)
	out.Write(marshalCanonical(rc.Signature))
	out.WriteByte('}')
	return out.Bytes()
}

// sameReceipt compares contents, for a checkpoint file that does not keep the signed bytes.
func sameReceipt(a, b Receipt) bool {
	return bytes.Equal(
		marshalCanonical(canonicalReceipt{Record: a.Record, Signature: a.Signature}),
		marshalCanonical(canonicalReceipt{Record: b.Record, Signature: b.Signature}),
	)
}

func digestOfRaw(rawRecord []byte) []byte {
	h := sha256.New()
	h.Write([]byte("vorteo-node-audit-v1\x00"))
	h.Write(rawRecord)
	return h.Sum(nil)
}

// Digest returns the domain-separated SHA-256 hash signed by the Node key.
func (r Record) Digest() []byte {
	return digestOfRaw(marshalCanonical(r))
}

// Valid verifies the ECDSA signature on the receipt.
func (rc Receipt) Valid(pub *ecdsa.PublicKey) bool {
	if rc.Record.Sequence == 0 {
		return false
	}
	signed := rc.signedRecord()
	if plainCutCharacters(string(signed)) != string(marshalCanonical(rc.Record)) {
		return false
	}
	return ecdsa.VerifyASN1(pub, digestOfRaw(signed), rc.Signature)
}

// ID returns the canonical SHA-256 digest of the serialized receipt.
func (rc Receipt) ID() string {
	sum := sha256.Sum256(rc.storedLine())
	return hex.EncodeToString(sum[:])
}

// WitnessFunc receives signed receipts in real time (e.g. streaming to a connected Host).
type WitnessFunc func(rc Receipt) error

// Logger maintains the append-only, signed local chain and optional live witnesses.
type Logger struct {
	dir    string
	nodeID string
	nodeFP string
	bootID string
	mode   protocol.AuditMode
	key    *ecdsa.PrivateKey
	pub    *ecdsa.PublicKey

	witnessMu sync.Mutex // serializes Append + witness delivery in strict sequence order
	mu        sync.Mutex
	f         *os.File
	last      Receipt
	size      int64
	fault     error
	witnesses map[string]WitnessFunc
}

// Open opens and verifies an existing audit chain (or initializes a new one) in dir.
func Open(dir, nodeID, nodeFP string, key *ecdsa.PrivateKey, mode protocol.AuditMode) (*Logger, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	logPath := filepath.Join(dir, "events.jsonl")
	f, err := os.OpenFile(logPath, os.O_RDWR|os.O_CREATE|os.O_APPEND, 0600)
	if err != nil {
		return nil, err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		f.Close()
		return nil, err
	}
	last, beforeLast, err := verifyStream(f, &key.PublicKey)
	if err != nil {
		f.Close()
		return nil, fmt.Errorf("audit chain integrity failure: %w", err)
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	headPath := filepath.Join(dir, "head.json")
	if last.Record.Sequence > 0 {
		var saved Receipt
		loadErr := identity.LoadJSON(headPath, &saved)
		switch {
		case loadErr == nil && sameReceipt(saved, last):
			// Exact checkpoint match.
		case loadErr == nil && last.Record.Sequence > 1 && sameReceipt(saved, beforeLast):
			// Strict 1-step forward crash recovery: events.jsonl fsynced before head.json updated.
			if err := identity.SaveJSON(headPath, canonicalReceipt{Record: last.Record, Signature: last.Signature}); err != nil {
				f.Close()
				return nil, fmt.Errorf("advance audit checkpoint after crash recovery: %w", err)
			}
		case errors.Is(loadErr, os.ErrNotExist) &&
			last.Record.Sequence == 1 && last.Record.Previous == "":
			// Strict 1-step forward crash recovery on the very first record before head.json was written.
			if err := identity.SaveJSON(headPath, canonicalReceipt{Record: last.Record, Signature: last.Signature}); err != nil {
				f.Close()
				return nil, fmt.Errorf("create audit checkpoint after crash recovery: %w", err)
			}
		default:
			f.Close()
			return nil, errors.New("audit checkpoint mismatch: preserve and reconcile log before restart")
		}
	} else if _, err := os.Lstat(headPath); err == nil {
		f.Close()
		return nil, errors.New("audit log truncated while head checkpoint exists")
	}
	bootID, err := identity.RandomHex(8)
	if err != nil {
		f.Close()
		return nil, err
	}
	if mode == "" {
		mode = protocol.AuditModeBuffered
	}
	return &Logger{
		dir:       dir,
		nodeID:    nodeID,
		nodeFP:    nodeFP,
		bootID:    bootID,
		mode:      mode,
		key:       key,
		pub:       &key.PublicKey,
		f:         f,
		last:      last,
		size:      st.Size(),
		witnesses: make(map[string]WitnessFunc),
	}, nil
}

// Close closes the underlying log file cleanly.
func (l *Logger) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f == nil {
		return nil
	}
	err := l.f.Close()
	l.f = nil
	return err
}

// RegisterWitness adds or replaces a live receipt witness callback (e.g. per connected Host).
func (l *Logger) RegisterWitness(id string, fn WitnessFunc) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if fn == nil {
		delete(l.witnesses, id)
		return
	}
	l.witnesses[id] = fn
}

// Head returns the latest signed receipt sequence and ID.
func (l *Logger) Head() (uint64, string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.last.Record.Sequence == 0 {
		return 0, ""
	}
	return l.last.Record.Sequence, l.last.ID()
}

// Append signs, persists, fsyncs, checkpoints, and witnesses an audit event.
// Witness delivery is serialized in strict sequence order via witnessMu.
// In strict mode, any witness error causes Append to return an error (fail-closed).
func (l *Logger) Append(ev Event) (Receipt, error) {
	l.witnessMu.Lock()
	defer l.witnessMu.Unlock()

	l.mu.Lock()
	if l.f == nil {
		l.mu.Unlock()
		return Receipt{}, errors.New("audit logger closed")
	}
	if l.fault != nil {
		err := l.fault
		l.mu.Unlock()
		return Receipt{}, err
	}
	st, err1 := os.Stat(l.f.Name())
	opened, err2 := l.f.Stat()
	if err1 != nil || err2 != nil || !os.SameFile(st, opened) || st.Size() != l.size {
		l.fault = errors.New("audit log replaced or externally resized")
		err := l.fault
		l.mu.Unlock()
		return Receipt{}, err
	}
	prev := ""
	if l.last.Record.Sequence > 0 {
		prev = l.last.ID()
	}
	rec := Record{
		Sequence:    l.last.Record.Sequence + 1,
		Previous:    prev,
		BootID:      l.bootID,
		NodeID:      l.nodeID,
		NodeFP:      l.nodeFP,
		TimestampNs: time.Now().UnixNano(),
		Event:       ev,
	}
	rawRec := marshalCanonical(rec)
	if bytes.Contains(rawRec, []byte(cutEscape)) {
		// Sign what a reader gets back, or this record could not be verified after a restart.
		var readBack Record
		if err := json.Unmarshal(rawRec, &readBack); err != nil {
			l.fault = err
			l.mu.Unlock()
			return Receipt{}, err
		}
		rec = readBack
		rawRec = marshalCanonical(rec)
	}
	sig, err := ecdsa.SignASN1(rand.Reader, l.key, digestOfRaw(rawRec))
	if err != nil {
		l.fault = err
		l.mu.Unlock()
		return Receipt{}, err
	}
	diskRC := canonicalReceipt{Record: rec, Signature: sig}
	rc := Receipt{Record: rec, Signature: sig, RawRecord: string(rawRec)}
	raw := marshalCanonical(diskRC)
	line := append(raw, '\n')
	if _, err := l.f.Write(line); err != nil {
		l.fault = err
		l.mu.Unlock()
		return Receipt{}, err
	}
	if err := l.f.Sync(); err != nil {
		l.fault = err
		l.mu.Unlock()
		return Receipt{}, err
	}
	if err := identity.SaveJSON(filepath.Join(l.dir, "head.json"), diskRC); err != nil {
		l.fault = err
		l.mu.Unlock()
		return Receipt{}, err
	}
	l.size += int64(len(line))
	l.last = rc

	// Snapshot witnesses to call outside the file lock (still serialized by witnessMu).
	witnessList := make([]WitnessFunc, 0, len(l.witnesses))
	for _, fn := range l.witnesses {
		witnessList = append(witnessList, fn)
	}
	mode := l.mode
	l.mu.Unlock()

	var witnessErr error
	for _, fn := range witnessList {
		if err := fn(rc); err != nil {
			witnessErr = err
		}
	}
	if mode == protocol.AuditModeStrict {
		if len(witnessList) == 0 {
			return rc, errors.New("strict audit mode requires an active external witness")
		}
		if witnessErr != nil {
			return rc, fmt.Errorf("strict audit witness rejected receipt: %w", witnessErr)
		}
	}
	return rc, nil
}

// ReadRange reads receipts with Sequence >= afterSeq+1 up to limit entries.
// Snapshots the committed file size under l.mu so concurrent Append never causes partial-line reads.
func (l *Logger) ReadRange(afterSeq uint64, limit int) ([]Receipt, error) {
	if limit <= 0 || limit > 1000 {
		limit = 200
	}
	l.mu.Lock()
	snapshotSize := l.size
	closed := l.f == nil
	l.mu.Unlock()

	logPath := filepath.Join(l.dir, "events.jsonl")
	f, err := os.Open(logPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	defer f.Close()
	if closed {
		if st, err := f.Stat(); err == nil {
			snapshotSize = st.Size()
		}
	}
	var out []Receipt
	scanner := bufio.NewScanner(io.LimitReader(f, snapshotSize))
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		rc, err := parseReceipt(line)
		if err != nil {
			return nil, err
		}
		if rc.Record.Sequence > afterSeq {
			out = append(out, rc)
			if len(out) >= limit {
				break
			}
		}
	}
	return out, scanner.Err()
}

// ReadRangeForTenant returns up to limit verified receipts strictly after afterSeq
// filtered to a single tenant (or all records when tenant is empty).
func (l *Logger) ReadRangeForTenant(afterSeq uint64, limit int, tenant string) ([]Receipt, error) {
	if tenant == "" {
		return l.ReadRange(afterSeq, limit)
	}
	if limit <= 0 || limit > 1000 {
		limit = 200
	}
	l.mu.Lock()
	snapshotSize := l.size
	closed := l.f == nil
	l.mu.Unlock()

	f, err := os.Open(filepath.Join(l.dir, "events.jsonl"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	defer f.Close()
	if closed {
		if st, err := f.Stat(); err == nil {
			snapshotSize = st.Size()
		}
	}
	var out []Receipt
	scanner := bufio.NewScanner(io.LimitReader(f, snapshotSize))
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		rc, err := parseReceipt(line)
		if err != nil {
			return nil, err
		}
		if rc.Record.Sequence > afterSeq && rc.Record.Event.Tenant == tenant {
			out = append(out, rc)
			if len(out) >= limit {
				break
			}
		}
	}
	return out, scanner.Err()
}

// VerifyStream verifies every signature, sequence number, prev hash, and canonical JSON encoding.
func VerifyStream(r io.Reader, pub *ecdsa.PublicKey) (Receipt, error) {
	last, _, err := verifyStream(r, pub)
	return last, err
}

// verifyStream also returns the verified record before the last one.
func verifyStream(r io.Reader, pub *ecdsa.PublicKey) (last, beforeLast Receipt, err error) {
	br := bufio.NewReaderSize(r, 64*1024)
	for {
		line, err := br.ReadBytes('\n')
		if errors.Is(err, io.EOF) && len(line) == 0 {
			return last, beforeLast, nil
		}
		if err != nil {
			return last, beforeLast, errors.New("incomplete or unreadable audit record")
		}
		trimmed := line[:len(line)-1]
		rc, err := parseReceipt(trimmed)
		if err != nil {
			return last, beforeLast, errors.New("corrupt audit JSON record")
		}
		expectedPrev := ""
		if last.Record.Sequence > 0 {
			expectedPrev = last.ID()
		}
		if !rc.Valid(pub) || rc.Record.Sequence != last.Record.Sequence+1 || rc.Record.Previous != expectedPrev {
			return last, beforeLast, fmt.Errorf("broken audit chain at sequence %d", rc.Record.Sequence)
		}
		if !bytes.Equal(rc.storedLine(), trimmed) {
			return last, beforeLast, fmt.Errorf("non-canonical audit record at sequence %d", rc.Record.Sequence)
		}
		beforeLast, last = last, rc
	}
}

// VerifyFiles verifies an exported events.jsonl against a Node's PEM certificate and trusted checkpoint.
func VerifyFiles(certPath, logPath, checkpointPath string) (Receipt, error) {
	certPEM, err := os.ReadFile(certPath)
	if err != nil {
		return Receipt{}, err
	}
	block, _ := pem.Decode(certPEM)
	if block == nil {
		return Receipt{}, errors.New("invalid PEM certificate")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return Receipt{}, err
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok {
		return Receipt{}, errors.New("certificate does not hold an ECDSA public key")
	}
	f, err := os.Open(logPath)
	if err != nil {
		return Receipt{}, err
	}
	defer f.Close()
	last, err := VerifyStream(f, pub)
	if err != nil {
		return Receipt{}, err
	}
	if checkpointPath != "" {
		var expected Receipt
		if err := identity.LoadJSON(checkpointPath, &expected); err != nil {
			return Receipt{}, errors.New("invalid audit checkpoint")
		}
		if !sameReceipt(last, expected) {
			if !expected.Valid(pub) {
				return Receipt{}, errors.New("invalid audit checkpoint")
			}
			return Receipt{}, errors.New("audit log does not match trusted checkpoint (possible tail truncation)")
		}
	}
	return last, nil
}
