package server

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"strings"
	"testing"
	"time"

	"github.com/labstack/echo/v5"
	"github.com/labstack/pitot/internal/api"
	"github.com/labstack/pitot/internal/auth"
	"github.com/labstack/pitot/internal/ingest"
	"github.com/labstack/pitot/internal/mcp"
	"github.com/labstack/pitot/internal/settings"
	"github.com/labstack/pitot/internal/store"
	telemetrystore "github.com/labstack/pitot/internal/telemetry/store"
	collectortrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/peer"
)

type acmeTestSubmitter struct{}

func (acmeTestSubmitter) Admit(context.Context, int) error                   { return nil }
func (acmeTestSubmitter) Submit(context.Context, telemetrystore.Batch) error { return nil }

func (l *acmeListener) httpClient(t *testing.T, h2 bool) *http.Client {
	t.Helper()
	tr := &http.Transport{
		TLSClientConfig: l.tls.Clone(), ForceAttemptHTTP2: h2,
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, l.addr)
		},
	}
	if !h2 {
		tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
	}
	t.Cleanup(tr.CloseIdleConnections)
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{Transport: tr, Jar: jar, Timeout: 5 * time.Second}
}

func (l *acmeListener) grpcExport(t *testing.T, token string) func() int64 {
	t.Helper()
	conn, err := grpc.NewClient(l.addr, grpc.WithTransportCredentials(credentials.NewTLS(l.tls.Clone())))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	client := collectortrace.NewTraceServiceClient(conn)
	return func() int64 {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		if token != "" {
			ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token)
		}
		var p peer.Peer
		if _, err := client.Export(ctx, &collectortrace.ExportTraceServiceRequest{}, grpc.Peer(&p)); err != nil {
			t.Fatal(err)
		}
		return p.AuthInfo.(credentials.TLSInfo).State.PeerCertificates[0].SerialNumber.Int64()
	}
}

func TestACMESharedListenerServesAPIAuthenticatedMCPAndOTLP(t *testing.T) {
	cfg := testACMEConfig(t)
	cfg.AuthMode = "local"
	db, err := store.NewSQLite(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	users := auth.NewUserStore(db.DB)
	sessions := auth.NewBrowserSessions(db.DB, time.Hour, 24*time.Hour, cfg.SecureCookies())
	audit := auth.NewAuditStore(db.DB)
	settingsStore := settings.NewStore(db.DB)
	setup := auth.NewSetup()
	setupToken, _, err := setup.Rotate()
	if err != nil {
		t.Fatal(err)
	}
	e := echo.New()
	e.HTTPErrorHandler = api.HTTPErrorHandler
	api.RegisterAuthMiddleware(e, users, sessions, audit, cfg)
	api.RegisterAuthRoutes(e, users, auth.NewCodeStore(db.DB, strings.Repeat("a", 32)), setup, settingsStore, sessions, audit, auth.SMTPConfig{}, cfg)
	oauth := auth.NewOAuthStore(db.DB)
	protect, err := api.NewMCPAuthorization(oauth, users, cfg.MCPResourceURL())
	if err != nil {
		t.Fatal(err)
	}
	mcpHTTP := mcp.NewWithIntelligence(nil, nil, nil, nil, "test").HTTPHandler()
	e.Any("/mcp", echo.WrapHandler(protect.ProtectMCP(mcpHTTP)))
	e.Any("/api/mcp", protect.ProtectBrowserMCP(sessions, mcpHTTP))
	ing := ingest.NewServer(cfg, acmeTestSubmitter{})
	g := grpc.NewServer(ingest.GRPCServerOptions(settingsStore)...)
	t.Cleanup(g.Stop)
	ingest.RegisterOTLP(g, ing)
	l := startACMEListener(t, cfg, nil, New("", e, ingest.NewHTTPHandler(ing, settingsStore), g), nil)
	origin := cfg.EffectivePublicURL()
	h1 := l.httpClient(t, false)
	resp, err := h1.Get(origin + "/api/auth/status")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 || resp.TLS.NegotiatedProtocol != "http/1.1" {
		t.Fatalf("HTTP/1.1 status: %s, %s", resp.Status, resp.Proto)
	}
	client := l.httpClient(t, true)
	post := func(path, body string, headers map[string]string) []byte {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, origin+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", origin)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != 200 || resp.ProtoMajor != 2 {
			t.Fatalf("%s: %s %s %s (%v)", path, resp.Proto, resp.Status, b, err)
		}
		return b
	}
	out := post("/api/auth/setup", fmt.Sprintf(`{"setup_token":%q,"email":"admin@example.com"}`, setupToken), nil)
	var info struct {
		Token    string `json:"ingest_token"`
		Endpoint string `json:"suggested_endpoint"`
	}
	if err := json.Unmarshal(out, &info); err != nil || info.Token == "" || info.Endpoint != origin {
		t.Fatal("setup response missing ingest token or ACME endpoint")
	}
	user, err := users.GetByEmail("admin@example.com")
	if err != nil {
		t.Fatal(err)
	}
	app, err := oauth.RegisterClient(t.Context(), "local client", "", []string{"http://localhost:1234/callback"})
	if err != nil {
		t.Fatal(err)
	}
	pair, err := oauth.IssueTokenPair(t.Context(), app.ClientID, user.ID, auth.MCPScopeTelemetryRead, cfg.MCPResourceURL())
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/mcp", "/mcp"} {
		headers := map[string]string{"MCP-Protocol-Version": mcp.ProtocolVersion, "Mcp-Method": "tools/list", "Accept": "application/json, text/event-stream", "Pitot-Request": "1"}
		if path == "/mcp" {
			headers["Authorization"] = "Bearer " + pair.AccessToken
		}
		b := post(path, fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":%q,"io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"test","version":"1"}}}}`, mcp.ProtocolVersion), headers)
		if !strings.Contains(string(b), `"get_overview"`) {
			t.Fatalf("%s did not return Pitot tools: %s", path, b)
		}
	}
	post("/v1/traces", "", map[string]string{"Content-Type": "application/x-protobuf", "Authorization": "Bearer " + info.Token})
	l.grpcExport(t, info.Token)()
	if l.ca.orders.Load() != 1 {
		t.Fatal("protocols did not share a single certificate")
	}
}

func TestACMERenewalKeepsHTTP2StreamAndGRPCConnection(t *testing.T) {
	release := make(chan struct{})
	app := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "before\n")
		w.(http.Flusher).Flush()
		select {
		case <-release:
			_, _ = io.WriteString(w, "after\n")
		case <-r.Context().Done():
		}
	})
	g := grpc.NewServer()
	collectortrace.RegisterTraceServiceServer(g, testTraceCollector{})
	t.Cleanup(g.Stop)
	type timer struct {
		delay time.Duration
		tick  chan time.Time
	}
	timers := make(chan timer, 4)
	l := startACMEListener(t, testACMEConfig(t), nil, New("", app, nil, g), func(m *ACMEManager) {
		m.after = func(d time.Duration) <-chan time.Time {
			tick := make(chan time.Time, 1)
			timers <- timer{d, tick}
			return tick
		}
	})
	fire := func(want time.Duration) {
		t.Helper()
		select {
		case next := <-timers:
			if next.delay != want {
				t.Fatalf("scheduled delay %v want %v", next.delay, want)
			}
			l.ca.offset.Add(int64(next.delay))
			next.tick <- l.ca.now()
		case <-time.After(3 * time.Second):
			t.Fatal("renewal was not scheduled")
		}
	}
	stream, err := l.httpClient(t, true).Get("https://" + testDomain + "/stream")
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	reader := bufio.NewReader(stream.Body)
	if line, err := reader.ReadString('\n'); err != nil || line != "before\n" || stream.ProtoMajor != 2 {
		t.Fatal("stream did not open over HTTP/2")
	}
	old := stream.TLS.PeerCertificates[0].SerialNumber.Int64()
	export := l.grpcExport(t, "")
	if export() != old {
		t.Fatal("gRPC did not receive initial certificate")
	}
	l.ca.mode.Store("invalid")
	fire(9 * time.Minute)
	// The retry timer starts only after the failed renewal has completed.
	var retry timer
	select {
	case retry = <-timers:
	case <-time.After(3 * time.Second):
		t.Fatal("missing renewal retry")
	}
	if retry.delay != time.Minute {
		t.Fatal(retry.delay)
	}
	if got, err := l.dial(testDomain); err != nil || got != old {
		t.Fatal("failed renewal interrupted service")
	}
	l.ca.mode.Store("hold")
	l.ca.offset.Add(int64(retry.delay))
	retry.tick <- l.ca.now()
	select {
	case <-l.ca.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("renewal did not start")
	}
	if got, err := l.dial(testDomain); err != nil || got != old {
		t.Fatal("in-flight renewal blocked a handshake")
	}
	close(l.ca.gate)
	select {
	case <-timers:
	case <-time.After(3 * time.Second):
		t.Fatal("renewal did not finish")
	}
	fresh, err := l.dial(testDomain)
	if err != nil || fresh == old || l.grpcExport(t, "")() != fresh {
		t.Fatalf("missing renewed certificate: %v", err)
	}
	if export() != old {
		t.Fatal("existing gRPC connection reconnected")
	}
	close(release)
	if line, err := reader.ReadString('\n'); err != nil || line != "after\n" {
		t.Fatalf("stream after renewal: %q, %v", line, err)
	}
}
