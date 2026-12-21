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

func TestTopologyEndpointsAndAuth(t *testing.T) {
	app, _ := newTestApp(t)
	app.topology = NewTopologyCollector("127.0.0.1:8787", "service-monitor.service")
	h := app.Handler()

	// 1. /api/topology must require authentication
	rr := doJSON(t, h, "GET", "/api/topology", nil, nil, false)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated /api/topology, got %d", rr.Code)
	}

	// 2. /map serves HTML page with CSP header
	rr = doJSON(t, h, "GET", "/map", nil, nil, false)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 for /map, got %d", rr.Code)
	}
	if !strings.Contains(rr.Body.String(), "graph-svg") {
		t.Fatalf("expected map.html content on /map")
	}
	if csp := rr.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") {
		t.Fatalf("missing strict CSP header on /map: %q", csp)
	}

	// 2b. /world serves 3D explorer HTML page and embedded Three.js module
	rr = doJSON(t, h, "GET", "/world", nil, nil, false)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 for /world, got %d", rr.Code)
	}
	if !strings.Contains(rr.Body.String(), "world-canvas") {
		t.Fatalf("expected world.html content on /world")
	}
	if csp := rr.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") {
		t.Fatalf("missing strict CSP header on /world: %q", csp)
	}
	rr = doJSON(t, h, "GET", "/vendor/three.module.min.js", nil, nil, false)
	if rr.Code != http.StatusOK || rr.Body.Len() < 100000 {
		t.Fatalf("expected embedded three.module.min.js, got %d (%d bytes)", rr.Code, rr.Body.Len())
	}

	// 3. Login & fetch authenticated /api/topology
	rr = doJSON(t, h, "POST", "/api/auth/login", map[string]string{"username": "owner", "password": "SuperSecret123!"}, nil, true)
	if rr.Code != http.StatusOK {
		t.Fatalf("login failed: %d", rr.Code)
	}
	sid := rr.Result().Cookies()[0]

	rr = doJSON(t, h, "GET", "/api/topology", nil, sid, false)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 for /api/topology, got %d: %s", rr.Code, rr.Body.String())
	}
	var graph TopologyGraph
	if err := json.Unmarshal(rr.Body.Bytes(), &graph); err != nil {
		t.Fatalf("decode topology: %v", err)
	}
	if len(graph.Nodes) == 0 || len(graph.Edges) == 0 {
		t.Fatalf("expected populated demo graph, got %d nodes and %d edges", len(graph.Nodes), len(graph.Edges))
	}
	if graph.Summary.TotalNodes != len(graph.Nodes) || graph.Summary.Connections != len(graph.Edges) {
		t.Fatalf("summary mismatch: %+v", graph.Summary)
	}
}

func TestTopologyDiscoveryRealisticVPS(t *testing.T) {
	tmp := t.TempDir()
	systemdDir := filepath.Join(tmp, "systemd")
	caddyDir := filepath.Join(tmp, "caddy")
	varLibDir := filepath.Join(tmp, "varlib")
	etcDir := filepath.Join(tmp, "etc")
	scriptDir := filepath.Join(tmp, "scripts")

	for _, d := range []string{
		systemdDir,
		filepath.Join(systemdDir, "caddy.service.d"),
		caddyDir,
		filepath.Join(varLibDir, "masinute"),
		etcDir,
		scriptDir,
	} {
		if err := os.MkdirAll(d, 0755); err != nil {
			t.Fatal(err)
		}
	}

	// Fake SQLite file in /var/lib/masinute
	if err := os.WriteFile(filepath.Join(varLibDir, "masinute", "leaderboard.db"), []byte("sqlite"), 0644); err != nil {
		t.Fatal(err)
	}

	// Fake env files with secrets (must NEVER leak in output!)
	cabinaEnv := filepath.Join(etcDir, "cabina-api.env")
	os.WriteFile(cabinaEnv, []byte("API_DOMAIN=cabina.example.sslip.io\nCABINA_DB="+filepath.Join(varLibDir, "cabina", "cabina.db")+"\n"), 0644)

	replogEnv := filepath.Join(etcDir, "replog.env")
	os.WriteFile(replogEnv, []byte("DATABASE_URL=postgres://replog:SUPER_SECRET_DB_PASS@127.0.0.1:5432/replog\nPORT=4000\n"), 0644)

	tgEnv := filepath.Join(etcDir, "tg.env")
	os.WriteFile(tgEnv, []byte("TELEGRAM_BOT_TOKEN=999:SUPER_SECRET_BOT_TOKEN\nCHAT_ID=12345\n"), 0644)

	tgScript := filepath.Join(scriptDir, "main.py")
	os.WriteFile(tgScript, []byte("import requests\nrequests.get('https://api.open-meteo.com/v1/forecast')\n"), 0644)

	// Caddy drop-in env & Caddyfile + imported snippet
	os.WriteFile(filepath.Join(systemdDir, "caddy.service.d", "override.conf"),
		[]byte("[Service]\nEnvironmentFile="+cabinaEnv+"\n"), 0644)

	cabinaCaddy := filepath.Join(caddyDir, "cabina.caddy")
	os.WriteFile(cabinaCaddy, []byte(`{$API_DOMAIN} {
	handle /api/* {
		reverse_proxy 127.0.0.1:5000
	}
	handle {
		root * /var/www/cabina
		file_server
	}
}
`), 0644)

	os.WriteFile(filepath.Join(caddyDir, "Caddyfile"), []byte(`masinute-balci.duckdns.org {
	handle_path /colyseus/* {
		reverse_proxy 127.0.0.1:2568
	}
	handle {
		root * /var/www/masinute
		file_server
	}
}

replog.duckdns.org {
	reverse_proxy 127.0.0.1:3000
}

import `+cabinaCaddy+`
`), 0644)

	// Systemd units
	os.WriteFile(filepath.Join(systemdDir, "masinute.service"), []byte(`[Unit]
Description=Mașinuțe de Bâlci (Colyseus)
[Service]
User=masinute
WorkingDirectory=/opt/masinute/current/server
ExecStart=/usr/bin/node /opt/masinute/current/server/index.js
Environment=PORT=2568
Environment=DB_PATH=`+filepath.Join(varLibDir, "masinute", "leaderboard.db")+`
StateDirectory=masinute
IPAddressDeny=any
ProtectSystem=strict
MemoryMax=250M
`), 0644)

	os.WriteFile(filepath.Join(systemdDir, "masinute-backup.service"), []byte(`[Unit]
Description=Mașinuțe backup
After=masinute.service
[Service]
Type=oneshot
StateDirectory=masinute
ExecStart=/usr/local/sbin/masinute-backup
`), 0644)

	os.WriteFile(filepath.Join(systemdDir, "masinute-backup.timer"), []byte(`[Unit]
Description=Daily backup
[Timer]
OnCalendar=*-*-* 04:45:00
`), 0644)

	os.WriteFile(filepath.Join(systemdDir, "cabina-api.service"), []byte(`[Unit]
Description=Cabina API
[Service]
User=cabina
EnvironmentFile=`+cabinaEnv+`
ExecStart=/opt/cabina-api/.venv/bin/gunicorn --bind 127.0.0.1:5000 app:app
`), 0644)

	os.WriteFile(filepath.Join(systemdDir, "replog-web.service"), []byte(`[Unit]
Description=RepLog Web (Next.js)
[Service]
User=replog
Environment=PORT=3000
Environment=INTERNAL_API_URL=http://127.0.0.1:4000
ExecStart=/usr/bin/node /opt/replog/web/.next/standalone/server.js
`), 0644)

	os.WriteFile(filepath.Join(systemdDir, "replog-api.service"), []byte(`[Unit]
Description=RepLog API
[Service]
User=replog
EnvironmentFile=`+replogEnv+`
ExecStart=/usr/bin/node /opt/replog/api/dist/index.js
`), 0644)

	os.WriteFile(filepath.Join(systemdDir, "telegram-notifier.service"), []byte(`[Unit]
Description=Telegram daily report
[Service]
Type=oneshot
EnvironmentFile=`+tgEnv+`
ExecStart=/usr/bin/python3 `+tgScript+`
`), 0644)

	os.WriteFile(filepath.Join(systemdDir, "telegram-notifier.timer"), []byte(`[Unit]
Description=Telegram schedule
[Timer]
OnCalendar=*-*-* 07,14,20:00:00 Europe/Bucharest
Unit=telegram-notifier.service
`), 0644)

	services := []ServiceInfo{
		{Name: "caddy.service", ShortName: "caddy", ActiveState: "active", SubState: "running", FragmentPath: "/lib/systemd/system/caddy.service"},
		{Name: "ssh.service", ShortName: "ssh", ActiveState: "active", SubState: "running", IsCritical: true, FragmentPath: "/lib/systemd/system/ssh.service"},
		{Name: "postgresql.service", ShortName: "postgresql", ActiveState: "active", SubState: "exited", FragmentPath: "/lib/systemd/system/postgresql.service"},
		{Name: "masinute.service", ShortName: "masinute", ActiveState: "active", SubState: "running", IsCustom: true, FragmentPath: filepath.Join(systemdDir, "masinute.service")},
		{Name: "masinute-backup.service", ShortName: "masinute-backup", ActiveState: "inactive", SubState: "dead", IsCustom: true, FragmentPath: filepath.Join(systemdDir, "masinute-backup.service")},
		{Name: "cabina-api.service", ShortName: "cabina-api", ActiveState: "active", SubState: "running", IsCustom: true, FragmentPath: filepath.Join(systemdDir, "cabina-api.service")},
		{Name: "replog-web.service", ShortName: "replog-web", ActiveState: "active", SubState: "running", IsCustom: true, FragmentPath: filepath.Join(systemdDir, "replog-web.service")},
		{Name: "replog-api.service", ShortName: "replog-api", ActiveState: "active", SubState: "running", IsCustom: true, FragmentPath: filepath.Join(systemdDir, "replog-api.service")},
		{Name: "telegram-notifier.service", ShortName: "telegram-notifier", ActiveState: "inactive", SubState: "dead", IsCustom: true, FragmentPath: filepath.Join(systemdDir, "telegram-notifier.service")},
		{Name: "service-monitor.service", ShortName: "service-monitor", ActiveState: "active", SubState: "running", IsCustom: true, IsSelf: true, FragmentPath: filepath.Join(systemdDir, "service-monitor.service")},
	}

	tc := &TopologyCollector{
		SystemdDir: systemdDir,
		CaddyDir:   caddyDir,
		VarLibDir:  varLibDir,
		ListenAddr: "127.0.0.1:8787",
		SelfUnit:   "service-monitor.service",
		SkipExec:   true,
	}

	graph := tc.Build(context.Background(), services, false)

	// CRITICAL: Ensure zero secrets leaked in serialized JSON
	rawJSON, err := json.Marshal(graph)
	if err != nil {
		t.Fatal(err)
	}
	jsonStr := string(rawJSON)
	for _, secret := range []string{"SUPER_SECRET_DB_PASS", "SUPER_SECRET_BOT_TOKEN"} {
		if strings.Contains(jsonStr, secret) {
			t.Fatalf("SECRET LEAKED into topology JSON: %s", secret)
		}
	}

	hasNode := func(id string) bool {
		for _, n := range graph.Nodes {
			if n.ID == id {
				return true
			}
		}
		return false
	}
	hasEdge := func(from, to string) bool {
		for _, e := range graph.Edges {
			if e.From == from && e.To == to {
				return true
			}
		}
		return false
	}

	// Verify resolved {$API_DOMAIN} from imported Caddy snippet
	if !hasNode("dom:cabina.example.sslip.io") {
		t.Fatalf("expected resolved Caddy placeholder domain cabina.example.sslip.io")
	}
	if !hasEdge("svc:caddy.service", "svc:cabina-api.service") {
		t.Fatalf("expected Caddy -> cabina-api proxy edge")
	}

	// Verify Masinute -> SQLite AND Masinute-Backup -> same SQLite node + Timer
	stID := "storage:" + filepath.Join(varLibDir, "masinute")
	if !hasEdge("svc:masinute.service", stID) {
		t.Fatalf("expected masinute -> shared sqlite storage edge")
	}
	if !hasEdge("svc:masinute-backup.service", stID) {
		t.Fatalf("expected masinute-backup -> shared sqlite storage edge")
	}
	if !hasEdge("timer:masinute-backup.timer", "svc:masinute-backup.service") {
		t.Fatalf("expected masinute-backup.timer -> masinute-backup.service edge")
	}

	// Verify RepLog 3-tier chain: Caddy -> replog-web -> replog-api -> PostgreSQL
	if !hasEdge("svc:caddy.service", "svc:replog-web.service") {
		t.Fatalf("expected Caddy -> replog-web edge")
	}
	if !hasEdge("svc:replog-web.service", "svc:replog-api.service") {
		t.Fatalf("expected replog-web -> replog-api internal HTTP edge")
	}
	if !hasEdge("svc:replog-api.service", "db:postgresql") {
		t.Fatalf("expected replog-api -> PostgreSQL edge")
	}

	// Verify replog-api was pushed to Layer 3 (downstream of replog-web in Layer 2)
	for _, n := range graph.Nodes {
		if n.ID == "svc:replog-api.service" && n.Layer != 3 {
			t.Fatalf("expected replog-api to be placed in layer 3, got %d", n.Layer)
		}
	}

	// Verify Telegram external APIs & timer
	if !hasEdge("timer:telegram-notifier.timer", "svc:telegram-notifier.service") {
		t.Fatalf("expected telegram-notifier.timer -> telegram-notifier.service edge")
	}
	if !hasEdge("svc:telegram-notifier.service", "ext:api.telegram.org") {
		t.Fatalf("expected telegram-notifier -> api.telegram.org edge")
	}
	if !hasEdge("svc:telegram-notifier.service", "ext:api.open-meteo.com") {
		t.Fatalf("expected telegram-notifier -> api.open-meteo.com edge")
	}

	// Verify SSH tunnel -> ssh.service -> service-monitor.service
	if !hasEdge("ingress:ssh-tunnel", "svc:ssh.service") || !hasEdge("svc:ssh.service", "svc:service-monitor.service") {
		t.Fatalf("expected SSH tunnel -> ssh.service -> service-monitor.service chain")
	}
}
