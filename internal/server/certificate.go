package server

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"time"
)

// CertificateReloader serves the last valid server identity to new handshakes.
type CertificateReloader struct {
	certFile, keyFile string
	now               func() time.Time
	stat              func(string) (os.FileInfo, error)
	readFile          func(string) ([]byte, error)

	mu          sync.Mutex
	nextCheck   time.Time
	certificate *tls.Certificate
	lastGood    pairInfo
	failedFiles pairInfo
	lastError   string
}

type pairInfo struct{ cert, key os.FileInfo }

func sameFile(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return os.SameFile(a, b) && a.ModTime().Equal(b.ModTime()) && a.Size() == b.Size()
}

func (p pairInfo) equal(other pairInfo) bool {
	return sameFile(p.cert, other.cert) && sameFile(p.key, other.key)
}

// LoadCertificate validates the initial pair before Pitot opens its stores.
func LoadCertificate(certFile, keyFile string) (*CertificateReloader, error) {
	r := &CertificateReloader{certFile: certFile, keyFile: keyFile, now: time.Now, stat: os.Stat, readFile: os.ReadFile}
	info, err := r.inspect()
	if err == nil {
		err = r.load(info)
	}
	if err != nil {
		return nil, fmt.Errorf("PITOT_TLS_CERT_FILE %q and PITOT_TLS_KEY_FILE %q: %w", certFile, keyFile, err)
	}
	r.nextCheck = r.now().Add(time.Second)
	return r, nil
}

func (r *CertificateReloader) inspect() (pairInfo, error) {
	cert, certErr := r.stat(r.certFile)
	key, keyErr := r.stat(r.keyFile)
	return pairInfo{cert, key}, errors.Join(certErr, keyErr)
}

func (r *CertificateReloader) load(info pairInfo) error {
	certPEM, err := r.readFile(r.certFile)
	if err != nil {
		return err
	}
	keyPEM, err := r.readFile(r.keyFile)
	if err != nil {
		return err
	}
	// LoadX509KeyPair's parser accepts a valid leaf followed by a truncated
	// intermediate. Check the same bytes we pass to the key matching check.
	if !completePEM(certPEM) || !completePEM(keyPEM) {
		return errors.New("invalid or incomplete PEM")
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		// Parser errors may quote PEM block labels supplied by the file.
		return errors.New("invalid or mismatched TLS certificate and private key")
	}
	for i, der := range pair.Certificate {
		if i == 0 && pair.Leaf != nil {
			continue
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			return errors.New("invalid TLS certificate in chain")
		}
		if i == 0 {
			pair.Leaf = cert
		}
	}
	after, err := r.inspect()
	if err != nil {
		return err
	}
	if !info.equal(after) {
		return errors.New("TLS files changed while loading the pair")
	}
	r.certificate, r.lastGood = &pair, info
	return nil
}

func completePEM(data []byte) bool {
	for len(bytes.TrimSpace(data)) > 0 {
		block, rest := pem.Decode(data)
		// Decode can skip a malformed block on the way to a valid one.
		if block == nil || bytes.Count(data[:len(data)-len(rest)], pemBegin) != 1 {
			return false
		}
		data = rest
	}
	return true
}

// GetCertificate implements tls.Config.GetCertificate. Only a successful
// load advances lastGood, so later handshakes retry an incomplete renewal.
func (r *CertificateReloader) GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	if now.Before(r.nextCheck) {
		return r.certificate, nil
	}
	r.nextCheck = now.Add(time.Second)
	info, err := r.inspect()
	if err == nil && !info.equal(r.lastGood) {
		if err = r.load(info); err == nil {
			slog.Info("reloaded TLS certificate", "cert_file", r.certFile, "key_file", r.keyFile)
		}
	}
	if err == nil {
		r.lastError = ""
	} else if err.Error() != r.lastError || !info.equal(r.failedFiles) {
		slog.Error("reload TLS certificate failed", "cert_file", r.certFile, "key_file", r.keyFile, "err", err)
		r.failedFiles, r.lastError = info, err.Error()
	}
	return r.certificate, nil
}
