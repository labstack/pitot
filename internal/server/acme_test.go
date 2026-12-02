package server

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/labstack/pitot/internal/config"
	"golang.org/x/crypto/acme"
)

const testDomain = "pitot.example.com"
const testToken = "local-challenge-token"

// localACME implements the directory, account, order, authorization, challenge
// and certificate endpoints used by the client. Its challenge verifier learns
// the account JWK from the registration on the wire, independently of Pitot.
type localACME struct {
	t                                      *testing.T
	root                                   *testCA
	server                                 *httptest.Server
	target                                 string
	epoch                                  time.Time
	offset                                 atomic.Int64
	calls, accounts, orders, deactivations atomic.Int64
	mode                                   atomic.Value
	gate                                   chan struct{}
	entered                                chan struct{}

	mu                 sync.Mutex
	thumbprint, status string
	der                []byte
}

func newLocalACME(t *testing.T, addr string) *localACME {
	t.Helper()
	ca := &localACME{t: t, root: newTestCA(t, "local ACME root", nil), target: addr, epoch: time.Now().UTC().Truncate(time.Second), entered: make(chan struct{}, 1), gate: make(chan struct{})}
	ca.mode.Store("")
	ca.server = httptest.NewServer(http.HandlerFunc(ca.serve))
	t.Cleanup(ca.server.Close)
	return ca
}

func (ca *localACME) now() time.Time { return ca.epoch.Add(time.Duration(ca.offset.Load())) }

func (ca *localACME) serve(w http.ResponseWriter, r *http.Request) {
	ca.mu.Lock()
	defer ca.mu.Unlock()
	base := "http://" + r.Host
	w.Header().Set("Replay-Nonce", strconv.FormatInt(ca.calls.Add(1), 10))
	write := func(code int, obj any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		if err := json.NewEncoder(w).Encode(obj); err != nil {
			ca.t.Error(err)
		}
	}
	type object = map[string]any
	if r.URL.Path == "/directory" {
		write(200, object{"newAccount": base + "/account", "newNonce": base + "/nonce", "newOrder": base + "/order", "meta": object{"termsOfService": base + "/terms"}})
		return
	}
	if r.URL.Path == "/nonce" {
		w.WriteHeader(200)
		return
	}
	var jws struct{ Protected, Payload string }
	if err := json.NewDecoder(r.Body).Decode(&jws); err != nil {
		ca.t.Error(err)
		w.WriteHeader(400)
		return
	}
	payload, err := base64.RawURLEncoding.DecodeString(jws.Payload)
	if err != nil {
		ca.t.Error(err)
		w.WriteHeader(400)
		return
	}
	identifier := object{"type": "dns", "value": testDomain}
	switch r.URL.Path {
	case "/account":
		ca.accounts.Add(1)
		header, err := base64.RawURLEncoding.DecodeString(jws.Protected)
		var protected struct{ JWK json.RawMessage }
		var acct struct {
			TermsOfServiceAgreed bool
			Contact              []string
		}
		if err != nil || json.Unmarshal(header, &protected) != nil || json.Unmarshal(payload, &acct) != nil || !acct.TermsOfServiceAgreed || !slices.Equal(acct.Contact, []string{"mailto:ops@example.com"}) {
			ca.t.Error("invalid ACME account registration")
			w.WriteHeader(400)
			return
		}
		// Re-encode only the RFC 7638 thumbprint members in lexical order.
		var key map[string]string
		if err := json.Unmarshal(protected.JWK, &key); err != nil {
			ca.t.Error(err)
			w.WriteHeader(400)
			return
		}
		encoded, _ := json.Marshal(map[string]string{"crv": key["crv"], "kty": key["kty"], "x": key["x"], "y": key["y"]})
		sum := sha256.Sum256(encoded)
		ca.thumbprint = base64.RawURLEncoding.EncodeToString(sum[:])
		w.Header().Set("Location", base+"/account/1")
		write(201, object{"status": "valid"})
	case "/order":
		ca.orders.Add(1)
		var order struct{ Identifiers []acme.AuthzID }
		if json.Unmarshal(payload, &order) != nil || !slices.Equal(order.Identifiers, acme.DomainIDs(testDomain)) {
			ca.t.Error("unexpected identifiers")
			w.WriteHeader(400)
			return
		}
		if ca.mode.Load() == "bad nonce" {
			write(400, object{"type": "urn:ietf:params:acme:error:badNonce", "detail": "stale nonce"})
			return
		}
		if ca.mode.Load() == "limited" {
			w.Header().Set("Retry-After", "600")
			write(429, object{"type": "urn:ietf:params:acme:error:rateLimited", "detail": "local order quota exhausted"})
			return
		}
		if ca.mode.Load() == "hold" {
			ca.entered <- struct{}{}
			select {
			case <-ca.gate:
			case <-r.Context().Done():
				return
			}
		}
		ca.status = "pending"
		w.Header().Set("Location", base+"/order/1")
		write(201, object{"status": "pending", "authorizations": []string{base + "/authz"}, "finalize": base + "/finalize"})
	case "/authz":
		if strings.Contains(string(payload), "deactivated") {
			ca.deactivations.Add(1)
			write(200, object{"status": "deactivated"})
			return
		}
		ch := object{"type": "tls-alpn-01", "status": ca.status, "url": base + "/challenge", "token": testToken}
		if ca.status == "invalid" {
			ch["error"] = object{"type": "urn:ietf:params:acme:error:unauthorized", "detail": "local challenge was rejected"}
		}
		write(200, object{"status": ca.status, "identifier": identifier, "challenges": []object{ch}})
	case "/challenge":
		if err := ca.verifyChallenge(); err != nil {
			ca.t.Error(err)
			w.WriteHeader(400)
			return
		}
		ca.status = "valid"
		if ca.mode.Load() == "invalid" {
			ca.status = "invalid"
		}
		write(200, object{"type": "tls-alpn-01", "status": "processing", "url": base + "/challenge", "token": testToken})
	case "/order/1":
		if ca.status != "valid" {
			ca.t.Error("order polled before authorization")
			w.WriteHeader(400)
			return
		}
		write(200, object{"status": "ready", "finalize": base + "/finalize"})
	case "/finalize":
		var req struct{ CSR string }
		if err := json.Unmarshal(payload, &req); err != nil {
			ca.t.Error(err)
			w.WriteHeader(400)
			return
		}
		raw, err := base64.RawURLEncoding.DecodeString(req.CSR)
		csr, parseErr := x509.ParseCertificateRequest(raw)
		if err != nil || parseErr != nil || csr.CheckSignature() != nil || !slices.Equal(csr.DNSNames, []string{testDomain}) {
			ca.t.Error("invalid ACME CSR")
			w.WriteHeader(400)
			return
		}
		key, ok := csr.PublicKey.(*ecdsa.PublicKey)
		if !ok || key.Curve.Params().Name != "P-256" {
			ca.t.Error("expected a P-256 CSR")
			w.WriteHeader(400)
			return
		}
		now := ca.now()
		leaf := &x509.Certificate{SerialNumber: big.NewInt(ca.orders.Load()), DNSNames: csr.DNSNames, NotBefore: now.Add(-time.Minute), NotAfter: now.Add(14 * time.Minute), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
		ca.der, err = x509.CreateCertificate(rand.Reader, leaf, ca.root.cert, key, ca.root.key)
		if err != nil {
			ca.t.Error(err)
			w.WriteHeader(500)
			return
		}
		write(200, object{"status": "valid", "certificate": base + "/certificate"})
	case "/certificate":
		w.Header().Set("Content-Type", "application/pem-certificate-chain")
		_ = pem.Encode(w, &pem.Block{Type: "CERTIFICATE", Bytes: ca.der})
	default:
		ca.t.Errorf("unexpected ACME path %s", r.URL.Path)
		w.WriteHeader(404)
	}
}

func (ca *localACME) verifyChallenge() error {
	// RFC 8737 authenticates a self-signed challenge by its critical extension.
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 3 * time.Second}, "tcp", ca.target, &tls.Config{
		ServerName: testDomain, MinVersion: tls.VersionTLS13, NextProtos: []string{acme.ALPNProto}, InsecureSkipVerify: true,
	})
	if err != nil {
		return err
	}
	defer conn.Close()
	state := conn.ConnectionState()
	if state.NegotiatedProtocol != acme.ALPNProto || state.Version != tls.VersionTLS13 || len(state.PeerCertificates) != 1 {
		return fmt.Errorf("invalid challenge handshake")
	}
	leaf := state.PeerCertificates[0]
	if !slices.Equal(leaf.DNSNames, []string{testDomain}) {
		return fmt.Errorf("invalid challenge SANs")
	}
	want := sha256.Sum256([]byte(testToken + "." + ca.thumbprint))
	for _, ext := range leaf.Extensions {
		if ext.Id.Equal(asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 1, 31}) {
			var digest []byte
			rest, err := asn1.Unmarshal(ext.Value, &digest)
			if ext.Critical && err == nil && len(rest) == 0 && bytes.Equal(digest, want[:]) {
				return nil
			}
		}
	}
	return fmt.Errorf("invalid acmeIdentifier digest or criticality")
}

type acmeListener struct {
	m    *ACMEManager
	ca   *localACME
	addr string
	tls  *tls.Config
}

func startACMEListener(t *testing.T, cfg config.Config, ca *localACME, srv *http.Server, customize func(*ACMEManager)) *acmeListener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	if ca == nil {
		ca = newLocalACME(t, ln.Addr().String())
	}
	ca.mu.Lock()
	ca.target = ln.Addr().String()
	ca.mu.Unlock()
	m, err := NewACMEManager(cfg)
	if err != nil {
		t.Fatal(err)
	}
	m.client.DirectoryURL = ca.server.URL + "/directory"
	m.client.HTTPClient = ca.server.Client()
	m.now = ca.now
	if customize != nil {
		customize(m)
	}
	m.Configure(srv)
	ctx, cancel := context.WithCancel(t.Context())
	go m.Run(ctx)
	done := make(chan error, 1)
	go func() { done <- srv.ServeTLS(ln, "", "") }()
	t.Cleanup(func() {
		cancel()
		_ = srv.Close()
		if err := <-done; err != http.ErrServerClosed {
			t.Error(err)
		}
		<-m.stopped
	})
	roots := x509.NewCertPool()
	roots.AddCert(ca.root.cert)
	return &acmeListener{m: m, ca: ca, addr: ln.Addr().String(), tls: &tls.Config{RootCAs: roots, ServerName: testDomain, Time: ca.now, MinVersion: tls.VersionTLS13, NextProtos: []string{"h2"}}}
}

func testACMEConfig(t *testing.T) config.Config {
	return config.Config{Addr: ":443", DataDir: t.TempDir(), TLSACMEDomain: "Pitot.Example.COM", TLSACMEEmail: "OPS@example.com"}
}

func (l *acmeListener) dial(name string) (int64, error) {
	cfg := l.tls.Clone()
	cfg.ServerName = name
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 3 * time.Second}, "tcp", l.addr, cfg)
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	return conn.ConnectionState().PeerCertificates[0].SerialNumber.Int64(), nil
}

func TestACMEHostPolicyCacheAndRestart(t *testing.T) {
	ca := newLocalACME(t, "")
	cfg := testACMEConfig(t)
	var serial int64
	t.Run("first start", func(t *testing.T) {
		l := startACMEListener(t, cfg, ca, New("", nil, nil, nil), nil)
		for _, host := range []string{"", "127.0.0.1", "other.example.com", "sub." + testDomain} {
			if _, err := l.dial(host); err == nil {
				t.Fatalf("accepted SNI %q", host)
			}
		}
		if ca.calls.Load() != 0 {
			t.Fatal("unrecognized hosts contacted CA")
		}
		var err error
		serial, err = l.dial(strings.ToUpper(testDomain))
		if err != nil {
			t.Fatal(err)
		}
		if ca.orders.Load() != 1 || ca.accounts.Load() != 1 {
			t.Fatal("expected one order and registration")
		}
		for name, want := range map[string]os.FileMode{"": 0o700, "account-key": 0o600, testDomain: 0o600} {
			info, err := os.Stat(filepath.Join(cfg.ACMEDir(), name))
			if err != nil || info.Mode().Perm() != want {
				t.Fatalf("wrong cache permissions for %q: %v, %v", name, info, err)
			}
		}
	})
	// A fresh client has neither its
	// directory nor account registration cached in memory.
	before := ca.calls.Load()
	l := startACMEListener(t, cfg, ca, New("", nil, nil, nil), nil)
	got, err := l.dial(testDomain)
	if err != nil || got != serial || ca.calls.Load() != before {
		t.Fatalf("cached handshake: serial=%d err=%v calls=%d", got, err, ca.calls.Load()-before)
	}
}

type logBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *logBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}
func (l *logBuffer) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

func TestACMEFailureBackoffAndRecovery(t *testing.T) {
	var logs logBuffer
	original := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelError})))
	defer slog.SetDefault(original)
	l := startACMEListener(t, testACMEConfig(t), nil, New("", nil, nil, nil), nil)
	for i, tc := range []struct {
		mode, reason string
		delay        time.Duration
	}{
		{"limited", "local order quota exhausted", 10 * time.Minute},
		{"invalid", "local challenge was rejected", 4 * time.Minute},
		{"invalid", "local challenge was rejected", 16 * time.Minute},
	} {
		l.ca.mode.Store(tc.mode)
		var group sync.WaitGroup
		for range 12 {
			group.Go(func() {
				if _, err := l.dial(testDomain); err == nil {
					t.Error("failed order served a certificate")
				}
			})
		}
		group.Wait()
		if l.ca.orders.Load() != int64(i+1) {
			t.Fatalf("concurrent handshakes issued %d orders", l.ca.orders.Load())
		}
		l.m.mu.Lock()
		delay := l.m.nextAttempt.Sub(l.ca.now())
		l.m.mu.Unlock()
		if delay != tc.delay {
			t.Fatalf("retry delay %v, want %v", delay, tc.delay)
		}
		count := l.ca.calls.Load()
		for range 3 {
			if _, err := l.dial(testDomain); err == nil {
				t.Fatal("expected cached failure")
			}
		}
		if l.ca.calls.Load() != count {
			t.Fatal("backoff contacted CA")
		}
		if lines := strings.Split(strings.TrimSpace(logs.String()), "\n"); len(lines) != i+1 || !strings.Contains(lines[i], tc.reason) {
			t.Fatalf("unexpected error logs: %s", logs.String())
		}
		l.ca.offset.Add(int64(delay))
	}
	l.ca.mode.Store("")
	if _, err := l.dial(testDomain); err != nil {
		t.Fatal(err)
	}
	if l.ca.orders.Load() != 4 || l.ca.deactivations.Load() != 2 {
		t.Fatalf("orders=%d deactivations=%d", l.ca.orders.Load(), l.ca.deactivations.Load())
	}
}

func TestACMEBadNonceRetriesAreBounded(t *testing.T) {
	l := startACMEListener(t, testACMEConfig(t), nil, New("", nil, nil, nil), nil)
	l.ca.mode.Store("bad nonce")
	if _, err := l.dial(testDomain); err == nil {
		t.Fatal("unexpected certificate")
	}
	if got := l.ca.orders.Load(); got != 3 {
		t.Fatalf("order POSTs = %d, want original plus two retries", got)
	}
}

func TestACMERejectsInvalidCacheDirectory(t *testing.T) {
	cfg := testACMEConfig(t)
	if err := os.WriteFile(cfg.ACMEDir(), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewACMEManager(cfg); err == nil {
		t.Fatal("accepted a regular file as ACME cache directory")
	}
}

func TestACMEGatewayRetryAfter(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	for _, header := range []string{"7200", now.Add(2 * time.Hour).Format(http.TimeFormat)} {
		err := &acme.Error{StatusCode: 429, Header: http.Header{"Retry-After": []string{header}}}
		if got := retryAfter(err, now); got != 2*time.Hour {
			t.Fatalf("Retry-After %q = %v", header, got)
		}
	}
}
