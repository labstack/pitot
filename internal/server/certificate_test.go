package server

import (
	"bytes"
	"crypto/x509"
	"encoding/pem"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type serverPair struct {
	der, certPEM, keyPEM []byte
}

func issueServerPair(t *testing.T, ca *testCA) serverPair {
	t.Helper()
	pair := ca.issue(t, []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, []net.IP{net.IPv4(127, 0, 0, 1)})
	key, err := x509.MarshalPKCS8PrivateKey(pair.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	return serverPair{pair.Certificate[0], pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: pair.Certificate[0]}),
		pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key})}
}

// Equal-sized files with explicit mtimes let each test control exactly which
// file metadata changes, independently of filesystem timestamp resolution.
func writePEM(t *testing.T, path string, data []byte, stamp time.Time) {
	t.Helper()
	data = append(bytes.Clone(data), bytes.Repeat([]byte{' '}, 1024-len(data))...)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
}

func loadTestCertificate(t *testing.T, certFile, keyFile string) (*CertificateReloader, func()) {
	t.Helper()
	r, err := LoadCertificate(certFile, keyFile)
	if err != nil {
		t.Fatal(err)
	}
	start := r.nextCheck.Add(-time.Second)
	var elapsed atomic.Int64
	r.now = func() time.Time { return start.Add(time.Duration(elapsed.Load())) }
	return r, func() { elapsed.Add(int64(time.Second)) }
}

func TestIncompleteRenewalKeepsServingAndRetriesUntilKeyMatches(t *testing.T) {
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	ca := newTestCA(t, "root", nil)
	old, renewed := issueServerPair(t, ca), issueServerPair(t, ca)
	stamp := time.Unix(100, 0)
	writePEM(t, certFile, old.certPEM, stamp)
	writePEM(t, keyFile, old.keyPEM, stamp)
	r, advance := loadTestCertificate(t, certFile, keyFile)
	var logs bytes.Buffer
	logger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(logger) })

	check := func(want serverPair, errors, reloads int) {
		t.Helper()
		advance()
		cert, err := r.GetCertificate(nil)
		if err != nil || cert.Leaf == nil || !bytes.Equal(cert.Leaf.Raw, want.der) {
			t.Fatalf("wrong certificate or handshake error: %v", err)
		}
		output := logs.String()
		if strings.Count(output, "level=ERROR") != errors || strings.Count(output, "level=INFO") != reloads ||
			!strings.Contains(output, certFile) || !strings.Contains(output, keyFile) ||
			strings.Contains(output, "private-input-marker") {
			t.Fatal("unexpected log levels, paths or PEM content")
		}
	}

	if err := os.Remove(certFile); err != nil {
		t.Fatal(err)
	}
	check(old, 1, 0)
	check(old, 1, 0)
	writePEM(t, certFile, pem.EncodeToMemory(&pem.Block{Type: "private-input-marker", Bytes: []byte{1}}), stamp.Add(-time.Second))
	check(old, 2, 0)
	check(old, 2, 0)
	writePEM(t, certFile, append(bytes.Clone(old.certPEM), []byte("-----BEGIN CERTIFICATE-----\n")...), stamp.Add(time.Second))
	check(old, 3, 0)
	writePEM(t, certFile, renewed.certPEM, stamp.Add(2*time.Second))
	check(old, 4, 0)
	check(old, 4, 0)
	// Complete the renewal without changing the failed check's metadata.
	writePEM(t, keyFile, renewed.keyPEM, stamp)
	check(renewed, 4, 1)
	check(renewed, 4, 1)
}

func TestConcurrentHandshakesBoundFileChecksAndReads(t *testing.T) {
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	pair := issueServerPair(t, newTestCA(t, "root", nil))
	stamp := time.Unix(100, 0)
	writePEM(t, certFile, pair.certPEM, stamp)
	writePEM(t, keyFile, pair.keyPEM, stamp)
	r, advance := loadTestCertificate(t, certFile, keyFile)
	var stats, reads atomic.Int32
	r.stat = func(path string) (os.FileInfo, error) { stats.Add(1); return os.Stat(path) }
	r.readFile = func(path string) ([]byte, error) { reads.Add(1); return os.ReadFile(path) }
	burst := func(wantStats, wantReads int32) {
		t.Helper()
		var wg sync.WaitGroup
		start := make(chan struct{})
		for range 64 {
			wg.Go(func() {
				<-start
				cert, err := r.GetCertificate(nil)
				if err != nil || cert == nil {
					t.Error("handshake lost its certificate")
				}
			})
		}
		close(start)
		wg.Wait()
		if stats.Load() != wantStats || reads.Load() != wantReads {
			t.Fatalf("file operations: %d stats, %d reads; want %d, %d", stats.Load(), reads.Load(), wantStats, wantReads)
		}
	}
	burst(0, 0)
	advance()
	burst(2, 0)
	writePEM(t, keyFile, pair.keyPEM, stamp.Add(time.Second))
	burst(2, 0)
	advance()
	burst(6, 2)
	advance()
	burst(8, 2)
}
