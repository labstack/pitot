package server

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/labstack/pitot/internal/config"
	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/acme/autocert"
)

// ACMEManager serves one ECDSA identity. Run owns ACME network I/O so a
// disconnected client cannot cancel issuance or block the CA's challenge.
type ACMEManager struct {
	domain, email, certKey string
	cache                  autocert.DirCache
	client                 *acme.Client
	now                    func() time.Time
	after                  func(time.Duration) <-chan time.Time
	request                chan struct{}
	stopped                chan struct{}

	// No disk or network I/O under mu. Closing changed publishes the result
	// to every handshake waiting for the same order.
	mu               sync.Mutex
	changed          chan struct{}
	cert, challenge  *tls.Certificate
	nextAttempt      time.Time
	handshakeTimeout time.Duration
	backoff          time.Duration
}

func NewACMEManager(cfg config.Config) (*ACMEManager, error) {
	domain, err := config.ParseACMEDomain(cfg.TLSACMEDomain)
	if err != nil {
		return nil, err
	}
	dir := cfg.ACMEDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, err
	}
	// Verify that renewal can write here even when both cache entries exist.
	probe, err := os.CreateTemp(dir, ".write-check-")
	if err != nil {
		return nil, err
	}
	if err := errors.Join(probe.Close(), os.Remove(probe.Name())); err != nil {
		return nil, err
	}
	m := &ACMEManager{
		domain: domain, certKey: domain, email: strings.ToLower(strings.TrimSpace(cfg.TLSACMEEmail)),
		cache: autocert.DirCache(dir), now: time.Now, after: time.After,
		request: make(chan struct{}, 1), changed: make(chan struct{}), stopped: make(chan struct{}),
	}
	// DirCache appends a random suffix to its temporary filename. Leave room
	// under NAME_MAX even for a maximum-length (253 byte) DNS name.
	if len(domain) > 240 {
		m.certKey = fmt.Sprintf("cert-%x", sha256.Sum256([]byte(domain)))
	}
	ctx := context.Background()
	account, err := m.accountKey(ctx)
	if err != nil {
		return nil, err
	}
	m.client = &acme.Client{Key: account, RetryBackoff: func(n int, _ *http.Request, res *http.Response) time.Duration {
		// The client retries a 400 only for badNonce. All other errors,
		// including 429, belong to the order-level backoff below.
		if n <= 2 && res.StatusCode == http.StatusBadRequest {
			return time.Millisecond
		}
		return 0
	}}
	data, err := m.readCache(ctx, m.certKey)
	if errors.Is(err, autocert.ErrCacheMiss) {
		return m, nil
	}
	if err != nil {
		return nil, err
	}
	m.cert, err = m.parsePair(data)
	if err != nil {
		return nil, fmt.Errorf("read cached ACME certificate: %w", err)
	}
	m.nextAttempt = renewalTime(m.cert.Leaf)
	if m.now().Before(m.cert.Leaf.NotBefore) {
		return nil, errors.New("cached ACME certificate is not yet valid")
	}
	return m, nil
}

func (m *ACMEManager) readCache(ctx context.Context, name string) ([]byte, error) {
	if err := os.Chmod(filepath.Join(string(m.cache), name), 0o600); err != nil {
		if os.IsNotExist(err) {
			return nil, autocert.ErrCacheMiss
		}
		return nil, err
	}
	return m.cache.Get(ctx, name)
}

func (m *ACMEManager) accountKey(ctx context.Context) (*ecdsa.PrivateKey, error) {
	const name = "account-key"
	data, err := m.readCache(ctx, name)
	if err == nil {
		return x509.ParseECPrivateKey(data)
	}
	if !errors.Is(err, autocert.ErrCacheMiss) {
		return nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	data, err = x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, err
	}
	return key, m.cache.Put(ctx, name, data)
}

func (m *ACMEManager) parsePair(data []byte) (*tls.Certificate, error) {
	pair, err := tls.X509KeyPair(data, data)
	if err != nil {
		return nil, errors.New("invalid ACME certificate or key")
	}
	pair.Leaf, err = x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return nil, err
	}
	if err := pair.Leaf.VerifyHostname(m.domain); err != nil {
		return nil, err
	}
	return &pair, nil
}

// Some gateways return a plain HTTP 429 instead of an ACME problem document.
func retryAfter(err error, now time.Time) time.Duration {
	if delay, ok := acme.RateLimit(err); ok {
		return delay
	}
	var response *acme.Error
	if !errors.As(err, &response) || response.StatusCode != http.StatusTooManyRequests {
		return 0
	}
	value := response.Header.Get("Retry-After")
	if seconds, err := strconv.ParseUint(value, 10, 32); err == nil {
		return time.Duration(seconds) * time.Second
	}
	date, err := http.ParseTime(value)
	if err != nil {
		return 0
	}
	return date.Sub(now)
}

func renewalTime(leaf *x509.Certificate) time.Time {
	lead := min(leaf.NotAfter.Sub(leaf.NotBefore)/3, 30*24*time.Hour)
	return leaf.NotAfter.Add(-lead)
}

func (m *ACMEManager) Configure(srv *http.Server) {
	m.handshakeTimeout = srv.ReadHeaderTimeout
	srv.TLSConfig.NextProtos = []string{"h2", "http/1.1", acme.ALPNProto}
	srv.TLSConfig.GetCertificate = m.GetCertificate

	// A resumed TLS 1.3 connection skips GetCertificate. Apply the same
	// name policy before resumption, and always prove the challenge with
	// a full handshake.
	validation := srv.TLSConfig.Clone()
	validation.SessionTicketsDisabled = true
	srv.TLSConfig.GetConfigForClient = func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		if !m.acceptsName(hello.ServerName) {
			return nil, errACMEHost
		}
		if isACMEChallenge(hello) {
			return validation, nil
		}
		return nil, nil
	}
}

var errACMEHost = errors.New("unrecognized TLS server name")

func (m *ACMEManager) acceptsName(name string) bool {
	if name == m.domain {
		return true
	}
	canonical, err := config.ParseACMEDomain(name)
	return err == nil && canonical == m.domain
}

func isACMEChallenge(hello *tls.ClientHelloInfo) bool {
	return len(hello.SupportedProtos) == 1 && hello.SupportedProtos[0] == acme.ALPNProto
}

func (m *ACMEManager) GetCertificate(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
	if !m.acceptsName(hello.ServerName) {
		return nil, errACMEHost
	}
	for {
		cert, changed, err := m.lookup(isACMEChallenge(hello))
		if changed == nil {
			return cert, err
		}
		select {
		case <-changed:
			// net/http starts its TLS I/O deadline before GetCertificate. A
			// cold order can outlast it. Give this handshake the normal time
			// to finish once issuance returns; net/http then resets deadlines.
			if m.handshakeTimeout > 0 {
				if err := hello.Conn.SetDeadline(time.Now().Add(m.handshakeTimeout)); err != nil {
					return nil, err
				}
			}
		case <-m.stopped:
			return nil, errors.New("ACME manager stopped")
		case <-hello.Context().Done():
			return nil, hello.Context().Err()
		}
	}
}

// lookup returns a certificate, an error, or the shared order's completion signal.
func (m *ACMEManager) lookup(challenge bool) (*tls.Certificate, <-chan struct{}, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if challenge {
		if m.challenge == nil {
			return nil, nil, errors.New("no active ACME challenge")
		}
		return m.challenge, nil, nil
	}

	now := m.now()
	if m.cert != nil && !now.Before(m.cert.Leaf.NotBefore) && now.Before(m.cert.Leaf.NotAfter) {
		return m.cert, nil, nil
	}
	if m.backoff > 0 && now.Before(m.nextAttempt) {
		return nil, nil, errors.New("ACME certificate unavailable during retry backoff")
	}
	select {
	case m.request <- struct{}{}:
	default:
	}
	return nil, m.changed, nil
}

// Run serializes first issuance and timed renewals. On a cold cache it waits
// for a matching client before contacting the CA.
func (m *ACMEManager) Run(ctx context.Context) {
	defer close(m.stopped)
	for ctx.Err() == nil {
		m.mu.Lock()
		next := m.nextAttempt
		m.mu.Unlock()
		var due <-chan time.Time
		if !next.IsZero() {
			due = m.after(next.Sub(m.now()))
		}
		select {
		case <-ctx.Done():
			return
		case <-due:
		case <-m.request:
			if m.now().Before(next) {
				continue
			}
		}

		attempt, cancel := context.WithTimeout(ctx, 5*time.Minute)
		cert, err := m.issue(attempt)
		cancel()
		if ctx.Err() != nil {
			return
		}
		m.mu.Lock()
		if err == nil {
			m.cert = cert
			m.nextAttempt = renewalTime(cert.Leaf)
			m.backoff = 0
		} else {
			m.backoff = max(time.Minute, min(time.Hour, 4*m.backoff))
			now := m.now()
			m.nextAttempt = now.Add(max(m.backoff, retryAfter(err, now)))
		}
		retryAt := m.nextAttempt
		close(m.changed)
		m.changed = make(chan struct{})
		m.mu.Unlock()
		if err != nil {
			slog.Error("ACME certificate issuance failed", "domain", m.domain, "err", err, "next_attempt", retryAt)
		} else {
			slog.Info("obtained ACME certificate", "domain", m.domain, "expires", cert.Leaf.NotAfter)
		}
	}
}

// Drive one order directly. autocert.Manager can try a second order after
// failed authorization, mask the CA reason and request a separate RSA pair.
func (m *ACMEManager) issue(ctx context.Context) (*tls.Certificate, error) {
	if m.client.KID == "" {
		account := new(acme.Account)
		if m.email != "" {
			account.Contact = []string{"mailto:" + m.email}
		}
		if _, err := m.client.Register(ctx, account, acme.AcceptTOS); err != nil && !errors.Is(err, acme.ErrAccountAlreadyExists) {
			return nil, err
		}
	}
	order, err := m.client.AuthorizeOrder(ctx, acme.DomainIDs(m.domain))
	if err != nil {
		return nil, err
	}
	for _, uri := range order.AuthzURLs {
		if err := m.authorize(ctx, uri); err != nil {
			return nil, err
		}
	}
	order, err = m.client.WaitOrder(ctx, order.URI)
	if err != nil {
		return nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	csr, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{DNSNames: []string{m.domain}}, key)
	if err != nil {
		return nil, err
	}
	chain, _, err := m.client.CreateCertFromOrder(ctx, order, csr, true)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, err
	}
	data := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der})
	for _, cert := range chain {
		data = append(data, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert})...)
	}
	pair, err := m.parsePair(data)
	if err != nil {
		return nil, err
	}
	now := m.now()
	if now.Before(pair.Leaf.NotBefore) || !now.Before(renewalTime(pair.Leaf)) {
		return nil, errors.New("issued ACME certificate outside usable lifetime")
	}
	return pair, m.cache.Put(ctx, m.certKey, data)
}

func (m *ACMEManager) authorize(ctx context.Context, uri string) (err error) {
	authz, err := m.client.GetAuthorization(ctx, uri)
	if err != nil {
		return err
	}
	if authz.Status == acme.StatusValid {
		return nil
	}
	if authz.Status != acme.StatusPending {
		return fmt.Errorf("unexpected ACME authorization status %s", authz.Status)
	}
	defer func() {
		if err != nil {
			// Best effort cleanup. Preserve the original validation error.
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			_ = m.client.RevokeAuthorization(cleanup, uri)
		}
	}()
	for _, ch := range authz.Challenges {
		if ch.Type != "tls-alpn-01" {
			continue
		}
		cert, err := m.client.TLSALPN01ChallengeCert(ch.Token, m.domain)
		if err != nil {
			return err
		}
		m.mu.Lock()
		m.challenge = &cert
		m.mu.Unlock()
		defer func() {
			m.mu.Lock()
			m.challenge = nil
			m.mu.Unlock()
		}()
		if _, err := m.client.Accept(ctx, ch); err != nil {
			return err
		}
		_, err = m.client.WaitAuthorization(ctx, uri)
		return err
	}
	return errors.New("ACME server did not offer tls-alpn-01")
}
