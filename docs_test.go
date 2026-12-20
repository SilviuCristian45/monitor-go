package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDocsEndpointsAndAuth(t *testing.T) {
	app, _ := newTestApp(t)
	app.docs = NewDocsCollector(nil)
	h := app.Handler()

	// 1. Unauthenticated API access must return 401
	rr := doJSON(t, h, "GET", "/api/docs", nil, nil, false)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated /api/docs, got %d", rr.Code)
	}
	rr = doJSON(t, h, "GET", "/api/docs/0123456789abcdef", nil, nil, false)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated /api/docs/{id}, got %d", rr.Code)
	}

	// 2. /docs page serves HTML with strict CSP header
	rr = doJSON(t, h, "GET", "/docs", nil, nil, false)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 for /docs, got %d", rr.Code)
	}
	if !strings.Contains(rr.Body.String(), "doc-rendered") {
		t.Fatalf("expected docs.html content on /docs")
	}
	if csp := rr.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") {
		t.Fatalf("missing strict CSP header on /docs: %q", csp)
	}

	// 3. Login & fetch authenticated /api/docs in demo mode
	rr = doJSON(t, h, "POST", "/api/auth/login", map[string]string{"username": "owner", "password": "SuperSecret123!"}, nil, true)
	if rr.Code != http.StatusOK {
		t.Fatalf("login failed: %d", rr.Code)
	}
	sid := rr.Result().Cookies()[0]

	rr = doJSON(t, h, "GET", "/api/docs", nil, sid, false)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 for /api/docs, got %d: %s", rr.Code, rr.Body.String())
	}

	var idx DocsIndexResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &idx); err != nil {
		t.Fatalf("decode docs index: %v", err)
	}
	if !idx.Demo || idx.TotalDocs < 3 || len(idx.Groups) < 3 {
		t.Fatalf("expected populated demo docs, got %+v", idx)
	}

	// 4. Fetch a specific document by ID
	firstDoc := idx.Groups[0].Docs[0]
	rr = doJSON(t, h, "GET", "/api/docs/"+firstDoc.ID, nil, sid, false)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 for doc %s, got %d: %s", firstDoc.ID, rr.Code, rr.Body.String())
	}
	var contentResp DocContentResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &contentResp); err != nil {
		t.Fatalf("decode doc content: %v", err)
	}
	if contentResp.Doc.ID != firstDoc.ID || strings.TrimSpace(contentResp.Content) == "" {
		t.Fatalf("unexpected doc content response: %+v", contentResp)
	}

	// 5. Reject invalid / path-traversal IDs with 400 and unknown valid hex ID with 404
	for _, bad := range []string{"..%2F..%2Fetc%2Fpasswd", "README.md", "zzzzzzzzzzzzzzzz"} {
		rr = doJSON(t, h, "GET", "/api/docs/"+bad, nil, sid, false)
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid doc id %q, got %d", bad, rr.Code)
		}
	}
	rr = doJSON(t, h, "GET", "/api/docs/deadbeefdeadbeef", nil, sid, false)
	if rr.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown doc id, got %d", rr.Code)
	}
}

func TestDocsDiscoveryRealisticVPS(t *testing.T) {
	tmp := t.TempDir()
	systemdDir := filepath.Join(tmp, "etc", "systemd", "system")
	homeUbuntu := filepath.Join(tmp, "home", "ubuntu")
	optDir := filepath.Join(tmp, "opt")

	dirs := []string{
		systemdDir,
		filepath.Join(homeUbuntu, "saniuta-deploy"),
		filepath.Join(homeUbuntu, "monitor"),
		filepath.Join(homeUbuntu, "vps-ops"),
		filepath.Join(homeUbuntu, "saniuta-deploy", "node_modules", "some-pkg"),
		filepath.Join(homeUbuntu, "monitor", ".git"),
		filepath.Join(homeUbuntu, "monitor", ".venv"),
		filepath.Join(optDir, "car-boss", "releases", "v0"),
		filepath.Join(optDir, "car-boss", "releases", "v1"),
		filepath.Join(optDir, "vps-ops"),
	}
	for _, d := range dirs {
		if err := os.MkdirAll(d, 0755); err != nil {
			t.Fatal(err)
		}
	}

	// Symlink /opt/car-boss/current -> releases/v1
	if err := os.Symlink(filepath.Join(optDir, "car-boss", "releases", "v1"), filepath.Join(optDir, "car-boss", "current")); err != nil {
		t.Fatal(err)
	}

	// Systemd unit files
	os.WriteFile(filepath.Join(systemdDir, "saniuta.service"), []byte("[Unit]\nDescription=Saniuta Game\n[Service]\nWorkingDirectory="+filepath.Join(optDir, "saniuta", "current")+"\n"), 0644)
	os.WriteFile(filepath.Join(systemdDir, "car-boss.service"), []byte("[Unit]\nDescription=Car Boss API\n[Service]\nWorkingDirectory="+filepath.Join(optDir, "car-boss", "current")+"\n"), 0644)
	os.WriteFile(filepath.Join(systemdDir, "service-monitor.service"), []byte("[Unit]\nDescription=Monitor\n[Service]\nWorkingDirectory="+filepath.Join(homeUbuntu, "monitor")+"\n"), 0644)

	// Real markdown docs
	os.WriteFile(filepath.Join(homeUbuntu, "saniuta-deploy", "README.md"), []byte("# Deploy Saniuta\n\nGhid complet de deploy pe VPS.\n"), 0644)
	os.WriteFile(filepath.Join(homeUbuntu, "saniuta-deploy", "SECURITY.md"), []byte("# Checklist Securitate\n\n- [x] Loopback only\n"), 0644)
	os.WriteFile(filepath.Join(homeUbuntu, "monitor", "README.md"), []byte("# Service Monitor\n\nDashboard systemd minimalist.\n"), 0644)
	os.WriteFile(filepath.Join(optDir, "car-boss", "releases", "v1", "README.md"), []byte("# Car Boss v1\n\nDocumentatie release curent.\n"), 0644)

	// Identical duplicate vps-ops README in /home and /opt (should deduplicate!)
	vpsOpsContent := []byte("# VPS Ops Suite\n\nBackup si restore automat.\n")
	os.WriteFile(filepath.Join(homeUbuntu, "vps-ops", "README.md"), vpsOpsContent, 0644)
	os.WriteFile(filepath.Join(optDir, "vps-ops", "README.md"), vpsOpsContent, 0644)

	// Traps that MUST be ignored
	os.WriteFile(filepath.Join(homeUbuntu, "saniuta-deploy", "node_modules", "some-pkg", "README.md"), []byte("# Third-party package\n"), 0644)
	os.WriteFile(filepath.Join(homeUbuntu, "monitor", ".git", "README.md"), []byte("# Git internal\n"), 0644)
	os.WriteFile(filepath.Join(homeUbuntu, "monitor", ".venv", "README.md"), []byte("# Venv internal\n"), 0644)
	os.WriteFile(filepath.Join(optDir, "car-boss", "releases", "v0", "README.md"), []byte("# Old release v0\n"), 0644)
	os.WriteFile(filepath.Join(homeUbuntu, "monitor", ".env"), []byte("SECRET_TOKEN=should_never_appear\n"), 0600)

	services := []ServiceInfo{
		{
			Name:         "saniuta.service",
			ShortName:    "saniuta",
			ActiveState:  "active",
			FragmentPath: filepath.Join(systemdDir, "saniuta.service"),
			IsCustom:     true,
		},
		{
			Name:         "car-boss.service",
			ShortName:    "car-boss",
			ActiveState:  "active",
			FragmentPath: filepath.Join(systemdDir, "car-boss.service"),
			IsCustom:     true,
		},
		{
			Name:         "service-monitor.service",
			ShortName:    "service-monitor",
			ActiveState:  "active",
			FragmentPath: filepath.Join(systemdDir, "service-monitor.service"),
			IsCustom:     true,
			IsSelf:       true,
		},
	}

	dc := &DocsCollector{
		SystemdDir: systemdDir,
		ScanRoots:  []string{optDir, homeUbuntu},
		index:      make(map[string]indexedDoc),
	}

	idx := dc.BuildIndex(context.Background(), services, false)

	// Expect exactly 5 unique docs:
	// 1. saniuta README.md
	// 2. saniuta SECURITY.md
	// 3. monitor README.md
	// 4. car-boss current/README.md (not v0!)
	// 5. vps-ops README.md (deduplicated)
	if idx.TotalDocs != 5 {
		b, _ := json.MarshalIndent(idx, "", "  ")
		t.Fatalf("expected 5 unique docs, got %d:\n%s", idx.TotalDocs, string(b))
	}

	byGroup := make(map[string]DocGroup)
	for _, g := range idx.Groups {
		byGroup[g.ID] = g
	}

	saniuta, ok := byGroup["saniuta"]
	if !ok {
		t.Fatalf("expected saniuta group, got groups: %+v", idx.Groups)
	}
	if saniuta.Unit != "saniuta.service" || saniuta.Status != "active" || len(saniuta.Docs) != 2 {
		t.Fatalf("unexpected saniuta group: %+v", saniuta)
	}
	if saniuta.Docs[0].Filename != "README.md" || saniuta.Docs[1].Filename != "SECURITY.md" {
		t.Fatalf("expected README.md before SECURITY.md, got: %s, %s", saniuta.Docs[0].Filename, saniuta.Docs[1].Filename)
	}
	if saniuta.Docs[0].Title != "Deploy Saniuta" {
		t.Fatalf("unexpected parsed title: %q", saniuta.Docs[0].Title)
	}

	carBoss, ok := byGroup["car-boss"]
	if !ok || len(carBoss.Docs) != 1 || carBoss.Docs[0].Title != "Car Boss v1" {
		t.Fatalf("expected car-boss current release doc, got: %+v", carBoss)
	}

	vpsOps, ok := byGroup["vps-ops"]
	if !ok || len(vpsOps.Docs) != 1 {
		t.Fatalf("expected deduplicated vps-ops doc, got: %+v", vpsOps)
	}

	// Verify reading document content works
	docResp, err := dc.GetDoc(context.Background(), saniuta.Docs[1].ID, services, false)
	if err != nil {
		t.Fatalf("GetDoc failed: %v", err)
	}
	if !strings.Contains(docResp.Content, "Loopback only") {
		t.Fatalf("unexpected content: %q", docResp.Content)
	}

	// Ensure no secrets or ignored paths leaked
	rawJSON, _ := json.Marshal(idx)
	s := string(rawJSON)
	for _, forbidden := range []string{"node_modules", ".git", ".venv", "Old release v0", "should_never_appear"} {
		if strings.Contains(s, forbidden) {
			t.Fatalf("forbidden string %q leaked into docs index", forbidden)
		}
	}
}
