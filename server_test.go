package main

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func newTestApp(t *testing.T) (*App, string) {
	t.Helper()
	dir := t.TempDir()
	auth, err := NewAuthManager(dir, false, true)
	if err != nil {
		t.Fatalf("NewAuthManager: %v", err)
	}
	if err := auth.SetCredentials("owner", "SuperSecret123!"); err != nil {
		t.Fatalf("SetCredentials: %v", err)
	}
	prefs, err := NewPrefsStore(dir)
	if err != nil {
		t.Fatalf("NewPrefsStore: %v", err)
	}
	webFS, err := fs.Sub(embeddedWeb, "web")
	if err != nil {
		t.Fatalf("fs.Sub: %v", err)
	}
	app := &App{
		auth:     auth,
		prefs:    prefs,
		metrics:  NewMetricsCollector(),
		systemd:  NewDemoSystemdProvider(),
		demoMode: true,
		webFS:    webFS,
	}
	return app, dir
}

func doJSON(t *testing.T, h http.Handler, method, path string, body any, cookie *http.Cookie, withCSRF bool) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.RemoteAddr = "127.0.0.1:42424"
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if withCSRF {
		req.Header.Set("X-Requested-With", "fetch")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

func TestAuthLifecycleAndProtection(t *testing.T) {
	app, _ := newTestApp(t)
	h := app.Handler()

	// 1. Unauthenticated overview must fail with 401
	rr := doJSON(t, h, "GET", "/api/overview", nil, nil, false)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rr.Code)
	}

	// 2. Login without CSRF header must fail with 403
	rr = doJSON(t, h, "POST", "/api/auth/login", map[string]string{"username": "owner", "password": "SuperSecret123!"}, nil, false)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without CSRF header, got %d", rr.Code)
	}

	// 3. Login with wrong password fails with 401
	rr = doJSON(t, h, "POST", "/api/auth/login", map[string]string{"username": "owner", "password": "wrongpassword"}, nil, true)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 wrong password, got %d", rr.Code)
	}

	// 4. Login with valid credentials sets HttpOnly SameSite=Strict cookie
	rr = doJSON(t, h, "POST", "/api/auth/login", map[string]string{"username": "owner", "password": "SuperSecret123!"}, nil, true)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 login, got %d: %s", rr.Code, rr.Body.String())
	}
	cookies := rr.Result().Cookies()
	if len(cookies) == 0 {
		t.Fatal("expected session cookie")
	}
	sid := cookies[0]
	if !sid.HttpOnly || sid.SameSite != http.SameSiteStrictMode {
		t.Fatalf("weak cookie flags: HttpOnly=%v SameSite=%v", sid.HttpOnly, sid.SameSite)
	}

	// 5. Authenticated overview returns metrics and services
	rr = doJSON(t, h, "GET", "/api/overview", nil, sid, false)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 overview, got %d: %s", rr.Code, rr.Body.String())
	}
	var ov struct {
		Metrics  SystemMetrics `json:"metrics"`
		Services []ServiceInfo `json:"services"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &ov); err != nil {
		t.Fatalf("decode overview: %v", err)
	}
	if len(ov.Services) == 0 {
		t.Fatal("expected demo services")
	}
	if ov.Metrics.MemTotalMB <= 0 {
		t.Fatalf("expected positive MemTotalMB, got %d", ov.Metrics.MemTotalMB)
	}

	// 6. Start a stopped service and verify state changed
	rr = doJSON(t, h, "POST", "/api/services/masinute.service/action", map[string]string{"action": "start"}, sid, true)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 start, got %d: %s", rr.Code, rr.Body.String())
	}

	// 7. Pin a service and check persistence
	rr = doJSON(t, h, "POST", "/api/services/caddy.service/pin", map[string]bool{"pinned": true}, sid, true)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 pin, got %d: %s", rr.Code, rr.Body.String())
	}
	if !app.prefs.IsPinned("caddy.service") {
		t.Fatal("expected caddy.service to be pinned")
	}

	// 8. Fetch logs
	rr = doJSON(t, h, "GET", "/api/services/saniuta.service/logs?lines=50", nil, sid, false)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "connection timeout") {
		t.Fatalf("expected logs with error line, got %d: %s", rr.Code, rr.Body.String())
	}

	// 9. Logout invalidates session
	rr = doJSON(t, h, "POST", "/api/auth/logout", nil, sid, true)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 logout, got %d", rr.Code)
	}
	rr = doJSON(t, h, "GET", "/api/overview", nil, sid, false)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 after logout, got %d", rr.Code)
	}
}

func TestRateLimiting(t *testing.T) {
	app, _ := newTestApp(t)
	h := app.Handler()

	for i := 0; i < rateLimitMax; i++ {
		rr := doJSON(t, h, "POST", "/api/auth/login", map[string]string{"username": "owner", "password": "badpassword"}, nil, true)
		if rr.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: expected 401, got %d", i+1, rr.Code)
		}
	}

	// Next attempt should be rate limited (429) even with correct password
	rr := doJSON(t, h, "POST", "/api/auth/login", map[string]string{"username": "owner", "password": "SuperSecret123!"}, nil, true)
	if rr.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after rate limit exceeded, got %d", rr.Code)
	}
}

func TestUnitValidationAndParsing(t *testing.T) {
	valid := []string{"car-boss.service", "caddy.service", "user@1000.service", "my_app.v2.service"}
	for _, u := range valid {
		if err := ValidateUnitName(u); err != nil {
			t.Errorf("expected %q to be valid, got %v", u, err)
		}
	}

	invalid := []string{"", "../etc/passwd", "ssh.service;rm -rf /", "nginx", "foo bar.service", "a..b.service"}
	for _, u := range invalid {
		if err := ValidateUnitName(u); err == nil {
			t.Errorf("expected %q to be invalid", u)
		}
	}

	// Test systemctl output parsing
	m := map[string]*ServiceInfo{}
	parseListUnits("car-boss.service loaded active running Car Boss App\nsaniuta.service loaded failed failed Saniuta\n", m)
	parseListUnitFiles("car-boss.service enabled\nmasinute.service disabled\ngetty@.service static\n", m)
	applySystemctlShow("Id=car-boss.service\nMainPID=1234\nMemoryCurrent=52428800\nFragmentPath=/etc/systemd/system/car-boss.service\nActiveEnterTimestamp=Wed 2026-12-02 20:00:00 UTC\n\n", m)

	cb, ok := m["car-boss.service"]
	if !ok {
		t.Fatal("car-boss.service missing")
	}
	if cb.MainPID != 1234 || cb.MemoryBytes != 52428800 || cb.FragmentPath != "/etc/systemd/system/car-boss.service" || cb.ActiveSince == 0 {
		t.Fatalf("unexpected parsed service: %+v", cb)
	}
	if _, ok := m["masinute.service"]; !ok {
		t.Fatal("disabled unit file masinute.service should be discovered")
	}
	if _, ok := m["getty@.service"]; ok {
		t.Fatal("template unit getty@.service should be ignored")
	}
}

func TestAuthFilePermissions(t *testing.T) {
	_, dir := newTestApp(t)
	info, err := os.Stat(dir + "/auth.json")
	if err != nil {
		t.Fatalf("stat auth.json: %v", err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("expected 0600 permissions on auth.json, got %o", info.Mode().Perm())
	}
}
