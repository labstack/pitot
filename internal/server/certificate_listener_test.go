package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	collectortrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/peer"
)

type testTraceCollector struct {
	collectortrace.UnimplementedTraceServiceServer
}

func (testTraceCollector) Export(context.Context, *collectortrace.ExportTraceServiceRequest) (*collectortrace.ExportTraceServiceResponse, error) {
	return &collectortrace.ExportTraceServiceResponse{}, nil
}

func TestNewHandshakesUseRenewedPairWhileActiveHTTP2StreamContinues(t *testing.T) {
	for _, layout := range []string{"in-place rewrite", "atomic Secret symlink swap"} {
		t.Run(layout, func(t *testing.T) {
			dir := t.TempDir()
			ca := newTestCA(t, "root", nil)
			old, renewed := issueServerPair(t, ca), issueServerPair(t, ca)
			certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
			stamp := time.Unix(100, 0)
			publish := func(pair serverPair, generation string) {
				t.Helper()
				if layout == "in-place rewrite" {
					stamp = stamp.Add(time.Second)
					writePEM(t, certFile, pair.certPEM, stamp)
					writePEM(t, keyFile, pair.keyPEM, stamp)
					return
				}
				target := filepath.Join(dir, generation)
				if err := os.Mkdir(target, 0o700); err != nil {
					t.Fatal(err)
				}
				// Both generations have identical mtimes and sizes.
				writePEM(t, filepath.Join(target, "cert.pem"), pair.certPEM, stamp)
				writePEM(t, filepath.Join(target, "key.pem"), pair.keyPEM, stamp)
				tmp := filepath.Join(dir, "..data_tmp")
				if err := os.Symlink(generation, tmp); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(tmp, filepath.Join(dir, "..data")); err != nil {
					t.Fatal(err)
				}
			}
			if layout == "atomic Secret symlink swap" {
				for _, path := range []string{certFile, keyFile} {
					if err := os.Symlink(filepath.Join("..data", filepath.Base(path)), path); err != nil {
						t.Fatal(err)
					}
				}
			}
			publish(old, "first")
			r, advance := loadTestCertificate(t, certFile, keyFile)
			release := make(chan struct{})
			app := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.URL.Path == "/stream" {
					_, _ = io.WriteString(w, "before\n")
					w.(http.Flusher).Flush()
					select {
					case <-release:
						_, _ = io.WriteString(w, "after\n")
					case <-req.Context().Done():
					}
				}
			})
			g := grpc.NewServer()
			collectortrace.RegisterTraceServiceServer(g, testTraceCollector{})
			defer g.Stop()
			roots := x509.NewCertPool()
			roots.AddCert(ca.cert)
			srv := New("", app, http.NotFoundHandler(), g)
			srv.TLSConfig.GetCertificate = r.GetCertificate
			RequireClientCertificates(srv, roots)
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- srv.ServeTLS(ln, "", "") }()
			defer func() {
				_ = srv.Close()
				if err := <-done; !errors.Is(err, http.ErrServerClosed) {
					t.Errorf("ServeTLS: %v", err)
				}
			}()
			clientTLS := &tls.Config{RootCAs: roots, Certificates: []tls.Certificate{ca.issue(t, []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, nil)}}
			addr := ln.Addr().String()
			client := func(config *tls.Config, h2 bool) *http.Client {
				tr := &http.Transport{TLSClientConfig: config.Clone(), ForceAttemptHTTP2: h2}
				if !h2 {
					tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
				}
				t.Cleanup(tr.CloseIdleConnections)
				return &http.Client{Transport: tr, Timeout: 10 * time.Second}
			}
			checkTLS := func(state tls.ConnectionState, protocol string, want serverPair) {
				t.Helper()
				if state.Version != tls.VersionTLS13 || state.NegotiatedProtocol != protocol || !bytes.Equal(state.PeerCertificates[0].Raw, want.der) {
					t.Fatalf("unexpected certificate or protocol: TLS %x, ALPN %q", state.Version, state.NegotiatedProtocol)
				}
			}
			checkNewConnections := func(want serverPair) {
				t.Helper()
				resp, err := client(clientTLS, false).Get("https://" + addr)
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
				checkTLS(*resp.TLS, "http/1.1", want)
				conn, err := grpc.NewClient(addr, grpc.WithTransportCredentials(credentials.NewTLS(clientTLS)))
				if err != nil {
					t.Fatal(err)
				}
				defer conn.Close()
				ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
				defer cancel()
				var remote peer.Peer
				if _, err := collectortrace.NewTraceServiceClient(conn).Export(ctx, &collectortrace.ExportTraceServiceRequest{}, grpc.Peer(&remote)); err != nil {
					t.Fatal(err)
				}
				checkTLS(remote.AuthInfo.(credentials.TLSInfo).State, "h2", want)
				if resp, err := client(&tls.Config{RootCAs: roots}, true).Get("https://" + addr); err == nil {
					resp.Body.Close()
					t.Fatal("listener accepted a client without a certificate")
				}
			}
			stream, err := client(clientTLS, true).Get("https://" + addr + "/stream")
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Body.Close()
			checkTLS(*stream.TLS, "h2", old)
			reader := bufio.NewReader(stream.Body)
			if line, err := reader.ReadString('\n'); err != nil || line != "before\n" {
				t.Fatalf("first stream event = %q, %v", line, err)
			}
			checkNewConnections(old)
			publish(renewed, "second")
			advance()
			checkNewConnections(renewed)
			close(release)
			if rest, err := io.ReadAll(reader); err != nil || string(rest) != "after\n" {
				t.Fatalf("remaining stream body = %q, %v", rest, err)
			}
		})
	}
}
