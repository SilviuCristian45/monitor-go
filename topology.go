package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

type TopologyGraph struct {
	Hostname    string         `json:"hostname"`
	GeneratedAt int64          `json:"generated_at"`
	Demo        bool           `json:"demo"`
	Summary     TopologyCounts `json:"summary"`
	Nodes       []TopoNode     `json:"nodes"`
	Edges       []TopoEdge     `json:"edges"`
}

type TopologyCounts struct {
	TotalNodes  int `json:"total_nodes"`
	Services    int `json:"services"`
	Active      int `json:"active"`
	Failed      int `json:"failed"`
	Domains     int `json:"domains"`
	Databases   int `json:"databases"`
	Timers      int `json:"timers"`
	Connections int `json:"connections"`
}

type TopoNode struct {
	ID          string            `json:"id"`
	Kind        string            `json:"kind"`     // domain, ingress, proxy, service, database, storage, static, timer, external, system
	Category    string            `json:"category"` // ingress, proxy, app, data, ops, external, system
	Layer       int               `json:"layer"`
	Group       string            `json:"group,omitempty"`
	Label       string            `json:"label"`
	Subtitle    string            `json:"subtitle,omitempty"`
	Unit        string            `json:"unit,omitempty"`
	Status      string            `json:"status"` // active, inactive, failed, transition, static, external
	SubState    string            `json:"sub_state,omitempty"`
	Tech        string            `json:"tech,omitempty"`
	Ports       []string          `json:"ports,omitempty"`
	Domains     []string          `json:"domains,omitempty"`
	MemoryBytes int64             `json:"memory_bytes,omitempty"`
	MemoryMax   string            `json:"memory_max,omitempty"`
	PID         int               `json:"pid,omitempty"`
	ActiveSince int64             `json:"active_since,omitempty"`
	User        string            `json:"user,omitempty"`
	WorkDir     string            `json:"work_dir,omitempty"`
	Path        string            `json:"path,omitempty"`
	Schedule    string            `json:"schedule,omitempty"`
	Description string            `json:"description,omitempty"`
	Badges      []string          `json:"badges,omitempty"`
	IsCustom    bool              `json:"is_custom,omitempty"`
	IsCritical  bool              `json:"is_critical,omitempty"`
	IsSelf      bool              `json:"is_self,omitempty"`
	Details     map[string]string `json:"details,omitempty"`
}

type TopoEdge struct {
	ID       string `json:"id"`
	From     string `json:"from"`
	To       string `json:"to"`
	Kind     string `json:"kind"` // http, ws, proxy, tcp, db, storage, static, timer, backup, ssh, external, systemd
	Label    string `json:"label,omitempty"`
	Detail   string `json:"detail,omitempty"`
	Live     bool   `json:"live,omitempty"`
	Animated bool   `json:"animated,omitempty"`
}

type TopologyCollector struct {
	SystemdDir string
	CaddyDir   string
	VarLibDir  string
	ListenAddr string
	SelfUnit   string
	SkipExec   bool // used in unit tests to avoid running ss/systemctl
}

func NewTopologyCollector(listenAddr, selfUnit string) *TopologyCollector {
	if selfUnit == "" {
		selfUnit = "service-monitor.service"
	}
	return &TopologyCollector{
		SystemdDir: "/etc/systemd/system",
		CaddyDir:   "/etc/caddy",
		VarLibDir:  "/var/lib",
		ListenAddr: listenAddr,
		SelfUnit:   selfUnit,
	}
}

type parsedUnit struct {
	Description    string
	Type           string
	User           string
	WorkDir        string
	ExecStarts     []string
	Envs           map[string]string
	EnvFiles       []string
	StateDirs      []string
	ReadWritePaths []string
	After          []string
	Wants          []string
	Requires       []string
	BindsTo        []string
	PartOf         []string
	MemoryMax      string
	IPAddressDeny  string
	IPAddressAllow string
	ProtectSystem  string
	PrivateNetwork string
	// Timer fields
	OnCalendar      []string
	OnUnitActiveSec string
	TargetUnit      string
}

type caddySite struct {
	Domains []string
	Proxies []caddyProxyRoute
	Statics []caddyStaticRoute
}

type caddyProxyRoute struct {
	PathPrefix string
	Host       string
	Port       string
	RawTarget  string
	IsWS       bool
}

type caddyStaticRoute struct {
	PathPrefix string
	Root       string
	Resolved   string
}

type socketListener struct {
	Proto string
	Bind  string
	Port  string
	PIDs  []int
	Unit  string
}

type socketConn struct {
	LocalIP    string
	LocalPort  string
	PeerIP     string
	PeerPort   string
	PID        int
	ClientUnit string
}

type timerRuntime struct {
	Unit     string
	Activates string
	Next     string
	Last     string
}

var (
	reListenPortFlag = regexp.MustCompile(`(?:--bind|--listen|-b)[=\s]+([^\s]+):(\d+)`)
	rePortFlag       = regexp.MustCompile(`(?:--port|-p)[=\s]+(\d+)`)
	reDataDirFlag    = regexp.MustCompile(`--data-dir[=\s]+([^\s"']+)`)
	reLocalURL       = regexp.MustCompile(`(?i)\b(?:https?|wss?)://(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\b`)
	reExtHTTPS       = regexp.MustCompile(`https://([a-zA-Z0-9][a-zA-Z0-9.-]+\.[a-zA-Z]{2,})`)
	reSSPID          = regexp.MustCompile(`pid=(\d+)`)
	reCgroupService  = regexp.MustCompile(`/([a-zA-Z0-9@_.\-]+\.service)\b`)
	reCaddyPlaceholder = regexp.MustCompile(`\{\$([A-Za-z_][A-Za-z0-9_]*)(?::([^}]*))?\}`)
	reHostPort       = regexp.MustCompile(`^(?:https?://)?(\[[^\]]+\]|[^:/\s]*):(\d+)$`)
)

func (tc *TopologyCollector) Build(ctx context.Context, services []ServiceInfo, includeSystem bool) TopologyGraph {
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "localhost"
	}

	g := &topoBuilder{
		nodes: make(map[string]*TopoNode),
		edges: make(map[string]*TopoEdge),
	}

	// Index services
	svcByName := make(map[string]ServiceInfo, len(services))
	pidToUnit := make(map[int]string, len(services))
	for _, s := range services {
		svcByName[s.Name] = s
		if s.MainPID > 0 {
			pidToUnit[s.MainPID] = s.Name
		}
	}

	// 1. Live sockets (listening ports & established loopback links)
	var listeners []socketListener
	var estConns []socketConn
	if !tc.SkipExec {
		listeners = tc.discoverListeners(ctx, pidToUnit)
		estConns = tc.discoverEstablishedLoopback(ctx, pidToUnit)
	}

	portToUnit := make(map[string]string)
	unitLivePorts := make(map[string][]string)
	for _, l := range listeners {
		if l.Unit != "" && l.Port != "" {
			if _, exists := portToUnit[l.Port]; !exists {
				portToUnit[l.Port] = l.Unit
			}
			label := formatPortLabel(l.Bind, l.Port)
			unitLivePorts[l.Unit] = appendUnique(unitLivePorts[l.Unit], label)
		}
	}

	// 2. Select services to include
	selected := make(map[string]ServiceInfo)
	var pgUnits []ServiceInfo
	for _, s := range services {
		if isPostgresUnit(s.Name) {
			pgUnits = append(pgUnits, s)
			continue
		}
		if s.IsCustom || s.Pinned || isInfraService(s.Name) {
			selected[s.Name] = s
			continue
		}
		if includeSystem && s.ActiveState == "active" && !isNoisySystemUnit(s.Name) {
			selected[s.Name] = s
		}
	}

	// 3. Parse unit files for selected services
	parsedUnits := make(map[string]*parsedUnit, len(selected))
	unitPorts := make(map[string][]string, len(selected))
	for name, svc := range selected {
		pu := tc.parseUnitWithDropins(svc.FragmentPath, name)
		parsedUnits[name] = pu

		// Collect configured ports + live ports
		ports := append([]string{}, unitLivePorts[name]...)
		for _, p := range extractConfiguredPorts(pu) {
			ports = appendUniquePort(ports, p)
			if _, exists := portToUnit[p]; !exists {
				portToUnit[p] = name
			}
		}
		if name == tc.SelfUnit && tc.ListenAddr != "" {
			if _, p := splitHostPortLoose(tc.ListenAddr); p != "" {
				ports = appendUniquePort(ports, tc.ListenAddr)
				portToUnit[p] = name
			}
		}
		unitPorts[name] = ports
	}

	// 4. Add PostgreSQL unified node if installed/running
	pgNodeID := ""
	var pgDBNames []string
	if len(pgUnits) > 0 || portToUnit["5432"] != "" {
		pgNodeID = "db:postgresql"
		pgNode := buildPostgresNode(pgUnits, unitLivePorts)
		g.addNode(pgNode)
		portToUnit["5432"] = pgNodeID
	}

	// 5. Build service nodes
	serviceNodeIDs := make(map[string]string, len(selected))
	for name, svc := range selected {
		pu := parsedUnits[name]
		nodeID := "svc:" + name
		serviceNodeIDs[name] = nodeID

		node := buildServiceNode(svc, pu, unitPorts[name])
		g.addNode(node)
	}

	// Ensure Caddy node exists if Caddyfile exists even if unit list didn't include it
	caddyUnit := findProxyUnit(selected)
	caddyNodeID := ""
	if caddyUnit != "" {
		caddyNodeID = serviceNodeIDs[caddyUnit]
	}

	// 6. Discover Caddy routes & static frontends
	caddySites := tc.parseCaddyConfig()
	if len(caddySites) > 0 && caddyNodeID == "" {
		caddyNodeID = "svc:caddy.service"
		g.addNode(&TopoNode{
			ID:       caddyNodeID,
			Kind:     "proxy",
			Category: "proxy",
			Layer:    1,
			Group:    "infra",
			Label:    "Caddy",
			Subtitle: "caddy.service",
			Unit:     "caddy.service",
			Status:   "active",
			Tech:     "Caddy",
			Ports:    []string{":80", ":443"},
		})
	}

	for _, site := range caddySites {
		for _, domain := range site.Domains {
			domID := "dom:" + domain
			domGroup := inferGroupFromDomain(domain)
			domNode := &TopoNode{
				ID:       domID,
				Kind:     "domain",
				Category: "ingress",
				Layer:    0,
				Group:    domGroup,
				Label:    domain,
				Subtitle: "HTTPS · Let's Encrypt",
				Status:   "active",
				Tech:     "HTTPS",
				Domains:  []string{domain},
				Details:  map[string]string{"domeniu": domain},
			}
			g.addNode(domNode)

			if caddyNodeID != "" {
				g.addEdge(&TopoEdge{
					From:     domID,
					To:       caddyNodeID,
					Kind:     "http",
					Label:    "HTTPS :443",
					Animated: g.isNodeActive(caddyNodeID),
				})
			}

			// Map reverse_proxy routes
			for _, pr := range site.Proxies {
				targetID := ""
				if u, ok := portToUnit[pr.Port]; ok {
					if strings.HasPrefix(u, "db:") || strings.HasPrefix(u, "svc:") {
						targetID = u
					} else if id, ok2 := serviceNodeIDs[u]; ok2 {
						targetID = id
					}
				}
				if targetID == "" {
					// Unknown local upstream listening on port
					targetID = "port:" + pr.Port
					g.addNode(&TopoNode{
						ID:       targetID,
						Kind:     "service",
						Category: "app",
						Layer:    2,
						Group:    domGroup,
						Label:    fmt.Sprintf("Serviciu :%s", pr.Port),
						Subtitle: pr.RawTarget,
						Status:   "inactive",
						Ports:    []string{":" + pr.Port},
					})
				}

				if tn := g.nodes[targetID]; tn != nil {
					tn.Domains = appendUnique(tn.Domains, domain)
					if domNode.Group == "" || domNode.Group == domGroup {
						if tn.Group != "" && tn.Group != "infra" {
							domNode.Group = tn.Group
						}
					}
				}

				edgeKind := "proxy"
				label := fmt.Sprintf("%s → :%s", nonEmpty(pr.PathPrefix, "/"), pr.Port)
				if pr.IsWS {
					edgeKind = "ws"
					label = fmt.Sprintf("WS %s → :%s", nonEmpty(pr.PathPrefix, "/"), pr.Port)
				}
				g.addEdge(&TopoEdge{
					From:     caddyNodeID,
					To:       targetID,
					Kind:     edgeKind,
					Label:    label,
					Detail:   fmt.Sprintf("%s%s -> %s", domain, pr.PathPrefix, pr.RawTarget),
					Animated: g.isNodeActive(caddyNodeID) && g.isNodeActive(targetID),
				})
			}

			// Map static roots
			for _, sr := range site.Statics {
				staticID := "static:" + sr.Root
				stGroup := inferGroupFromPath(sr.Resolved)
				if stGroup == "" {
					stGroup = inferGroupFromPath(sr.Root)
				}
				if stGroup == "" {
					stGroup = domNode.Group
				}
				baseName := filepath.Base(sr.Root)
				sub := sr.Root
				if sr.Resolved != "" && sr.Resolved != sr.Root {
					sub = sr.Root + " → " + sr.Resolved
				}
				g.addNode(&TopoNode{
					ID:          staticID,
					Kind:        "static",
					Category:    "app",
					Layer:       2,
					Group:       stGroup,
					Label:       fmt.Sprintf("Static · %s", baseName),
					Subtitle:    sr.Root,
					Status:      "static",
					Tech:        "Static",
					Path:        sr.Root,
					Domains:     []string{domain},
					Description: sub,
					Details: map[string]string{
						"cale":      sr.Root,
						"destinatie": sr.Resolved,
						"domeniu":   domain,
					},
				})
				if domNode.Group == "" && stGroup != "" {
					domNode.Group = stGroup
				}
				g.addEdge(&TopoEdge{
					From:   caddyNodeID,
					To:     staticID,
					Kind:   "static",
					Label:  fmt.Sprintf("static %s", nonEmpty(sr.PathPrefix, "/")),
					Detail: fmt.Sprintf("%s%s -> %s", domain, sr.PathPrefix, sr.Root),
				})
			}
		}
	}

	// 7. Inspect service connections: DBs, SQLite/state dirs, loopback URLs, external APIs, systemd deps
	storageOwners := make(map[string][]string) // storageID -> unit names
	for name, svc := range selected {
		pu := parsedUnits[name]
		srcID := serviceNodeIDs[name]
		srcNode := g.nodes[srcID]
		isBackup := isBackupService(name, pu)
		isLoopbackOnly := strings.EqualFold(pu.IPAddressDeny, "any") || strings.EqualFold(pu.PrivateNetwork, "true") || strings.EqualFold(pu.PrivateNetwork, "yes")

		// 7a. PostgreSQL references in env or systemd deps
		pgDB := detectPostgresDB(pu)
		usesPG := pgDB != "" || referencesUnit(pu, "postgresql") || (isBackup && scriptMentionsPostgres(pu))
		if usesPG {
			if pgNodeID == "" {
				pgNodeID = "db:postgresql"
				g.addNode(&TopoNode{
					ID:       pgNodeID,
					Kind:     "database",
					Category: "data",
					Layer:    4,
					Group:    "infra",
					Label:    "PostgreSQL",
					Subtitle: "postgresql.service",
					Unit:     "postgresql.service",
					Status:   "active",
					Tech:     "PostgreSQL",
					Ports:    []string{"127.0.0.1:5432"},
				})
			}
			if pgDB != "" {
				pgDBNames = appendUnique(pgDBNames, pgDB)
			}
			edgeKind := "db"
			label := "PostgreSQL :5432"
			if pgDB != "" {
				label = "PG · " + pgDB
			}
			if isBackup {
				edgeKind = "backup"
				label = "backup PG"
				if pgDB != "" {
					label = "pg_dump · " + pgDB
				}
			}
			g.addEdge(&TopoEdge{
				From:     srcID,
				To:       pgNodeID,
				Kind:     edgeKind,
				Label:    label,
				Animated: !isBackup && svc.ActiveState == "active" && g.isNodeActive(pgNodeID),
			})
		}

		// 7b. SQLite & StateDirectory / data-dir storage nodes
		storageDirs := tc.detectStorageDirs(pu)
		for _, st := range storageDirs {
			stID := "storage:" + st.Dir
			stGroup := srcNode.Group
			if stGroup == "" || stGroup == "infra" {
				stGroup = inferGroupFromPath(st.Dir)
			}
			existing := g.nodes[stID]
			if existing == nil {
				label := st.Label
				tech := st.Tech
				g.addNode(&TopoNode{
					ID:          stID,
					Kind:        "storage",
					Category:    "data",
					Layer:       4,
					Group:       stGroup,
					Label:       label,
					Subtitle:    st.Subtitle,
					Status:      "static",
					Tech:        tech,
					Path:        st.Dir,
					Description: st.FullPath,
					Details: map[string]string{
						"director": st.Dir,
						"tip":      tech,
					},
				})
				if st.FileName != "" {
					g.nodes[stID].Details["fisier"] = st.FileName
				}
			} else {
				// Upgrade label/tech if SQLite file discovered from another unit
				if st.Tech == "SQLite" && existing.Tech != "SQLite" {
					existing.Tech = "SQLite"
					existing.Label = st.Label
				}
				if st.FileName != "" && existing.Details["fisier"] == "" {
					existing.Subtitle = st.FileName
					existing.Details["fisier"] = st.FileName
				}
			}
			storageOwners[stID] = appendUnique(storageOwners[stID], name)

			edgeKind := "storage"
			edgeLabel := "SQLite"
			if st.Tech != "SQLite" {
				edgeLabel = "stocare"
			}
			if isBackup {
				edgeKind = "backup"
				edgeLabel = "backup " + st.Tech
			}
			g.addEdge(&TopoEdge{
				From:     srcID,
				To:       stID,
				Kind:     edgeKind,
				Label:    edgeLabel,
				Detail:   st.FullPath,
				Animated: !isBackup && svc.ActiveState == "active",
			})
		}

		// 7c. Localhost upstream URLs in env (service-to-service HTTP/WS calls)
		for _, targetPort := range extractLocalUpstreamPorts(pu) {
			// Skip own listening port
			if hasPort(unitPorts[name], targetPort) {
				continue
			}
			if targetUnit, ok := portToUnit[targetPort]; ok && targetUnit != name {
				targetID := targetUnit
				if !strings.HasPrefix(targetID, "db:") && !strings.HasPrefix(targetID, "svc:") {
					targetID = serviceNodeIDs[targetUnit]
				}
				if targetID != "" && targetID != srcID {
					edgeKind := "http"
					if strings.HasPrefix(targetID, "db:") {
						edgeKind = "db"
					}
					g.addEdge(&TopoEdge{
						From:     srcID,
						To:       targetID,
						Kind:     edgeKind,
						Label:    fmt.Sprintf("HTTP :%s", targetPort),
						Animated: svc.ActiveState == "active" && g.isNodeActive(targetID),
					})
				}
			}
		}

		// 7d. External API integrations (for non-loopback-only custom services)
		if svc.IsCustom && !isLoopbackOnly && !isBackup {
			extAPIs := detectExternalAPIs(pu)
			for _, ext := range extAPIs {
				extID := "ext:" + ext.Host
				g.addNode(&TopoNode{
					ID:          extID,
					Kind:        "external",
					Category:    "external",
					Layer:       4,
					Group:       srcNode.Group,
					Label:       ext.Name,
					Subtitle:    ext.Host,
					Status:      "external",
					Tech:        "HTTPS API",
					Description: "API extern apelat prin HTTPS",
					Details:     map[string]string{"host": ext.Host},
				})
				g.addEdge(&TopoEdge{
					From:     srcID,
					To:       extID,
					Kind:     "external",
					Label:    ext.EdgeLabel,
					Animated: svc.ActiveState == "active",
				})
			}
		}

		// 7e. Backup service -> target service fallback if not linked to DB/storage
		if isBackup {
			hasTarget := false
			for _, e := range g.edges {
				if e.From == srcID && (e.Kind == "backup" || e.Kind == "storage" || e.Kind == "db") {
					hasTarget = true
					break
				}
			}
			if !hasTarget {
				if targetSvc := inferBackupTargetService(name, pu, selected); targetSvc != "" {
					g.addEdge(&TopoEdge{
						From:  srcID,
						To:    serviceNodeIDs[targetSvc],
						Kind:  "backup",
						Label: "backup",
					})
				}
			}
		}
	}

	// Update PostgreSQL node details with discovered databases
	if pgNodeID != "" && len(pgDBNames) > 0 {
		sort.Strings(pgDBNames)
		if pgNode := g.nodes[pgNodeID]; pgNode != nil {
			pgNode.Subtitle = "DB: " + strings.Join(pgDBNames, ", ")
			if pgNode.Details == nil {
				pgNode.Details = map[string]string{}
			}
			pgNode.Details["baze_de_date"] = strings.Join(pgDBNames, ", ")
		}
	}

	// 8. Live established loopback TCP connections (verifies service-to-service & service-to-DB edges)
	for _, conn := range estConns {
		if conn.ClientUnit == "" || conn.PeerPort == "" {
			continue
		}
		srcID := serviceNodeIDs[conn.ClientUnit]
		if srcID == "" {
			continue
		}
		targetUnit := portToUnit[conn.PeerPort]
		if targetUnit == "" || targetUnit == conn.ClientUnit {
			continue
		}
		targetID := targetUnit
		if !strings.HasPrefix(targetID, "db:") && !strings.HasPrefix(targetID, "svc:") {
			targetID = serviceNodeIDs[targetUnit]
		}
		if targetID == "" || targetID == srcID {
			continue
		}
		// Avoid duplicating a Caddy proxy edge
		if existing := g.findEdge(srcID, targetID); existing != nil {
			existing.Live = true
			existing.Animated = true
			continue
		}
		kind := "tcp"
		label := fmt.Sprintf("TCP :%s", conn.PeerPort)
		if strings.HasPrefix(targetID, "db:") {
			kind = "db"
			label = fmt.Sprintf("DB :%s (live)", conn.PeerPort)
		} else if srcID == caddyNodeID {
			kind = "proxy"
			label = fmt.Sprintf("proxy :%s", conn.PeerPort)
		}
		g.addEdge(&TopoEdge{
			From:     srcID,
			To:       targetID,
			Kind:     kind,
			Label:    label,
			Live:     true,
			Animated: true,
		})
	}

	// 9. Systemd unit dependencies (Requires/BindsTo/After between custom services, avoiding noise)
	for name := range selected {
		pu := parsedUnits[name]
		srcID := serviceNodeIDs[name]
		if isInfraService(name) {
			continue
		}
		deps := append([]string{}, pu.Requires...)
		deps = append(deps, pu.BindsTo...)
		deps = append(deps, pu.PartOf...)
		for _, dep := range deps {
			if !strings.HasSuffix(dep, ".service") {
				continue
			}
			if isPostgresUnit(dep) && pgNodeID != "" {
				if g.findEdge(srcID, pgNodeID) == nil {
					g.addEdge(&TopoEdge{From: srcID, To: pgNodeID, Kind: "db", Label: "Requires PG"})
				}
				continue
			}
			if targetID, ok := serviceNodeIDs[dep]; ok && targetID != srcID && !isInfraService(dep) {
				if g.findEdge(srcID, targetID) == nil && g.findEdge(targetID, srcID) == nil {
					g.addEdge(&TopoEdge{
						From:  srcID,
						To:    targetID,
						Kind:  "systemd",
						Label: "depends on",
					})
				}
			}
		}
	}

	// 10. Systemd Timers targeting services on the map
	timers := tc.discoverTimers(ctx)
	for _, t := range timers {
		targetID := serviceNodeIDs[t.TargetUnit]
		if targetID == "" {
			continue
		}
		targetNode := g.nodes[targetID]
		timerID := "timer:" + t.Name
		isBackupTimer := strings.Contains(strings.ToLower(t.Name), "backup") || (targetNode != nil && targetNode.Category == "ops")
		layer := 0
		if isBackupTimer {
			layer = 6
		}
		status := "active"
		if t.ActiveState != "" {
			status = t.ActiveState
		}
		sched := t.Schedule
		if sched == "" {
			sched = "programat"
		}
		details := map[string]string{
			"unitate": t.Name,
			"tinta":   t.TargetUnit,
			"program": sched,
		}
		if t.Next != "" {
			details["urmatoarea_rulare"] = t.Next
		}
		if t.Last != "" {
			details["ultima_rulare"] = t.Last
		}
		g.addNode(&TopoNode{
			ID:          timerID,
			Kind:        "timer",
			Category:    "ops",
			Layer:       layer,
			Group:       targetNode.Group,
			Label:       strings.TrimSuffix(t.Name, ".timer"),
			Subtitle:    sched,
			Status:      status,
			Tech:        "Timer",
			Schedule:    sched,
			Description: t.Description,
			Details:     details,
		})
		g.addEdge(&TopoEdge{
			From:  timerID,
			To:    targetID,
			Kind:  "timer",
			Label: "declanșează",
		})
	}

	// 11. SSH Tunnel -> SSH Daemon -> Service Monitor
	selfID := serviceNodeIDs[tc.SelfUnit]
	sshID := ""
	for _, cand := range []string{"ssh.service", "sshd.service"} {
		if id, ok := serviceNodeIDs[cand]; ok {
			sshID = id
			break
		}
	}
	if selfID != "" {
		// Check if Caddy already proxies service-monitor
		proxiedByCaddy := caddyNodeID != "" && g.findEdge(caddyNodeID, selfID) != nil
		if !proxiedByCaddy {
			tunnelID := "ingress:ssh-tunnel"
			port := "8787"
			if _, p := splitHostPortLoose(tc.ListenAddr); p != "" {
				port = p
			}
			g.addNode(&TopoNode{
				ID:          tunnelID,
				Kind:        "ingress",
				Category:    "ingress",
				Layer:       0,
				Group:       "monitor",
				Label:       "Tunel SSH privat",
				Subtitle:    fmt.Sprintf("127.0.0.1:%s (fără port public)", port),
				Status:      "active",
				Tech:        "SSH Tunnel",
				Description: "Acces privat la panoul de monitorizare prin ssh -L",
				Details:     map[string]string{"tunel": fmt.Sprintf("ssh -L %s:127.0.0.1:%s", port, port)},
			})
			if sshID != "" {
				g.addEdge(&TopoEdge{
					From:     tunnelID,
					To:       sshID,
					Kind:     "ssh",
					Label:    "SSH :22",
					Animated: g.isNodeActive(sshID),
				})
				g.addEdge(&TopoEdge{
					From:     sshID,
					To:       selfID,
					Kind:     "ssh",
					Label:    fmt.Sprintf("forward :%s", port),
					Animated: g.isNodeActive(sshID) && g.isNodeActive(selfID),
				})
			} else {
				g.addEdge(&TopoEdge{
					From:     tunnelID,
					To:       selfID,
					Kind:     "ssh",
					Label:    fmt.Sprintf("tunnel :%s", port),
					Animated: g.isNodeActive(selfID),
				})
			}
		}
	}

	// 12. Refine layers so service-to-service callers stay left of callees (e.g. replog-web -> replog-api)
	g.refineLayers()

	return g.finalize(hostname, false)
}

func (tc *TopologyCollector) BuildDemo(services []ServiceInfo) TopologyGraph {
	g := &topoBuilder{
		nodes: make(map[string]*TopoNode),
		edges: make(map[string]*TopoEdge),
	}

	statusOf := func(unit, fallback string) (string, string, int64, int) {
		for _, s := range services {
			if s.Name == unit {
				return s.ActiveState, s.SubState, s.MemoryBytes, s.MainPID
			}
		}
		return fallback, "running", 0, 0
	}

	stCaddy, subCaddy, memCaddy, pidCaddy := statusOf("caddy.service", "active")
	stSSH, subSSH, memSSH, pidSSH := statusOf("ssh.service", "active")
	stCarBoss, subCarBoss, memCarBoss, pidCarBoss := statusOf("car-boss.service", "active")
	stSaniuta, subSaniuta, memSaniuta, pidSaniuta := statusOf("saniuta.service", "failed")
	stMasinute, subMasinute, memMasinute, pidMasinute := statusOf("masinute.service", "inactive")
	stTG, subTG, memTG, pidTG := statusOf("telegram-notifier.service", "active")
	stMon, subMon, memMon, pidMon := statusOf("service-monitor.service", "active")

	// Ingress & Domains
	g.addNode(&TopoNode{ID: "dom:car-boss.duckdns.org", Kind: "domain", Category: "ingress", Layer: 0, Group: "car-boss", Label: "car-boss.duckdns.org", Subtitle: "HTTPS · Let's Encrypt", Status: "active", Tech: "HTTPS"})
	g.addNode(&TopoNode{ID: "dom:masinute-balci.duckdns.org", Kind: "domain", Category: "ingress", Layer: 0, Group: "masinute", Label: "masinute-balci.duckdns.org", Subtitle: "HTTPS · Let's Encrypt", Status: "active", Tech: "HTTPS"})
	g.addNode(&TopoNode{ID: "dom:saniuta-la-vale.duckdns.org", Kind: "domain", Category: "ingress", Layer: 0, Group: "saniuta", Label: "saniuta-la-vale.duckdns.org", Subtitle: "HTTPS · Let's Encrypt", Status: "active", Tech: "HTTPS"})
	g.addNode(&TopoNode{ID: "ingress:ssh-tunnel", Kind: "ingress", Category: "ingress", Layer: 0, Group: "monitor", Label: "Tunel SSH privat", Subtitle: "127.0.0.1:8787", Status: "active", Tech: "SSH Tunnel"})
	g.addNode(&TopoNode{ID: "timer:telegram-notifier.timer", Kind: "timer", Category: "ops", Layer: 0, Group: "telegram", Label: "telegram-notifier", Subtitle: "07,14,20:00 Europe/Bucharest", Status: "active", Tech: "Timer", Schedule: "07,14,20:00 Europe/Bucharest"})

	// Proxy / Gateway
	g.addNode(&TopoNode{ID: "svc:caddy.service", Kind: "proxy", Category: "proxy", Layer: 1, Group: "infra", Label: "Caddy", Subtitle: "caddy.service", Unit: "caddy.service", Status: stCaddy, SubState: subCaddy, Tech: "Caddy", Ports: []string{":80", ":443"}, MemoryBytes: memCaddy, PID: pidCaddy})
	g.addNode(&TopoNode{ID: "svc:ssh.service", Kind: "proxy", Category: "proxy", Layer: 1, Group: "infra", Label: "SSH", Subtitle: "ssh.service", Unit: "ssh.service", Status: stSSH, SubState: subSSH, Tech: "OpenSSH", Ports: []string{":22"}, MemoryBytes: memSSH, PID: pidSSH, IsCritical: true, Badges: []string{"critic"}})

	// App Services
	g.addNode(&TopoNode{ID: "svc:car-boss.service", Kind: "service", Category: "app", Layer: 2, Group: "car-boss", Label: "car-boss", Subtitle: "car-boss.service", Unit: "car-boss.service", Status: stCarBoss, SubState: subCarBoss, Tech: "Node.js", Ports: []string{"127.0.0.1:2571"}, Domains: []string{"car-boss.duckdns.org"}, MemoryBytes: memCarBoss, PID: pidCarBoss, IsCustom: true, Badges: []string{"custom"}})
	g.addNode(&TopoNode{ID: "svc:masinute.service", Kind: "service", Category: "app", Layer: 2, Group: "masinute", Label: "masinute", Subtitle: "masinute.service", Unit: "masinute.service", Status: stMasinute, SubState: subMasinute, Tech: "Colyseus / Node.js", Ports: []string{"127.0.0.1:2568"}, Domains: []string{"masinute-balci.duckdns.org"}, MemoryBytes: memMasinute, PID: pidMasinute, IsCustom: true, Badges: []string{"custom", "loopback-only"}})
	g.addNode(&TopoNode{ID: "svc:saniuta.service", Kind: "service", Category: "app", Layer: 2, Group: "saniuta", Label: "saniuta", Subtitle: "saniuta.service", Unit: "saniuta.service", Status: stSaniuta, SubState: subSaniuta, Tech: "Colyseus / Node.js", Ports: []string{"127.0.0.1:2570"}, Domains: []string{"saniuta-la-vale.duckdns.org"}, MemoryBytes: memSaniuta, PID: pidSaniuta, IsCustom: true, Badges: []string{"custom", "loopback-only"}})
	g.addNode(&TopoNode{ID: "svc:telegram-notifier.service", Kind: "service", Category: "app", Layer: 2, Group: "telegram", Label: "telegram-notifier", Subtitle: "telegram-notifier.service", Unit: "telegram-notifier.service", Status: stTG, SubState: subTG, Tech: "Python", MemoryBytes: memTG, PID: pidTG, IsCustom: true, Badges: []string{"custom"}})
	g.addNode(&TopoNode{ID: "svc:service-monitor.service", Kind: "service", Category: "app", Layer: 2, Group: "monitor", Label: "service-monitor", Subtitle: "service-monitor.service", Unit: "service-monitor.service", Status: stMon, SubState: subMon, Tech: "Go", Ports: []string{"127.0.0.1:8787"}, MemoryBytes: memMon, PID: pidMon, IsCustom: true, IsSelf: true, Badges: []string{"custom", "monitor"}})

	// Storage & External
	g.addNode(&TopoNode{ID: "storage:/var/lib/masinute", Kind: "storage", Category: "data", Layer: 4, Group: "masinute", Label: "SQLite · masinute", Subtitle: "leaderboard.db", Status: "static", Tech: "SQLite", Path: "/var/lib/masinute"})
	g.addNode(&TopoNode{ID: "storage:/var/lib/saniuta", Kind: "storage", Category: "data", Layer: 4, Group: "saniuta", Label: "SQLite · saniuta", Subtitle: "leaderboard.db", Status: "static", Tech: "SQLite", Path: "/var/lib/saniuta"})
	g.addNode(&TopoNode{ID: "ext:api.telegram.org", Kind: "external", Category: "external", Layer: 4, Group: "telegram", Label: "Telegram Bot API", Subtitle: "api.telegram.org", Status: "external", Tech: "HTTPS API"})
	g.addNode(&TopoNode{ID: "ext:api.open-meteo.com", Kind: "external", Category: "external", Layer: 4, Group: "telegram", Label: "Open-Meteo API", Subtitle: "api.open-meteo.com", Status: "external", Tech: "HTTPS API"})

	// Edges
	g.addEdge(&TopoEdge{From: "dom:car-boss.duckdns.org", To: "svc:caddy.service", Kind: "http", Label: "HTTPS :443", Animated: true})
	g.addEdge(&TopoEdge{From: "dom:masinute-balci.duckdns.org", To: "svc:caddy.service", Kind: "http", Label: "HTTPS :443", Animated: true})
	g.addEdge(&TopoEdge{From: "dom:saniuta-la-vale.duckdns.org", To: "svc:caddy.service", Kind: "http", Label: "HTTPS :443", Animated: true})
	g.addEdge(&TopoEdge{From: "svc:caddy.service", To: "svc:car-boss.service", Kind: "proxy", Label: "/ → :2571", Animated: stCarBoss == "active"})
	g.addEdge(&TopoEdge{From: "svc:caddy.service", To: "svc:masinute.service", Kind: "ws", Label: "WS /colyseus/* → :2568", Animated: stMasinute == "active"})
	g.addEdge(&TopoEdge{From: "svc:caddy.service", To: "svc:saniuta.service", Kind: "ws", Label: "WS /colyseus/* → :2570", Animated: stSaniuta == "active"})
	g.addEdge(&TopoEdge{From: "svc:masinute.service", To: "storage:/var/lib/masinute", Kind: "storage", Label: "SQLite", Animated: stMasinute == "active"})
	g.addEdge(&TopoEdge{From: "svc:saniuta.service", To: "storage:/var/lib/saniuta", Kind: "storage", Label: "SQLite", Animated: stSaniuta == "active"})
	g.addEdge(&TopoEdge{From: "timer:telegram-notifier.timer", To: "svc:telegram-notifier.service", Kind: "timer", Label: "declanșează"})
	g.addEdge(&TopoEdge{From: "svc:telegram-notifier.service", To: "ext:api.telegram.org", Kind: "external", Label: "Bot API", Animated: stTG == "active"})
	g.addEdge(&TopoEdge{From: "svc:telegram-notifier.service", To: "ext:api.open-meteo.com", Kind: "external", Label: "Weather API", Animated: stTG == "active"})
	g.addEdge(&TopoEdge{From: "ingress:ssh-tunnel", To: "svc:ssh.service", Kind: "ssh", Label: "SSH :22", Animated: true})
	g.addEdge(&TopoEdge{From: "svc:ssh.service", To: "svc:service-monitor.service", Kind: "ssh", Label: "forward :8787", Animated: true})

	return g.finalize("demo-vps", true)
}

/* ---------------- Internal Builder ---------------- */

type topoBuilder struct {
	nodes map[string]*TopoNode
	edges map[string]*TopoEdge
}

func (b *topoBuilder) addNode(n *TopoNode) {
	if n == nil || n.ID == "" {
		return
	}
	if _, exists := b.nodes[n.ID]; !exists {
		b.nodes[n.ID] = n
	}
}

func (b *topoBuilder) isNodeActive(id string) bool {
	if n, ok := b.nodes[id]; ok {
		return n.Status == "active" || n.Status == "static" || n.Status == "external"
	}
	return false
}

func (b *topoBuilder) findEdge(from, to string) *TopoEdge {
	for _, e := range b.edges {
		if e.From == from && e.To == to {
			return e
		}
	}
	return nil
}

func (b *topoBuilder) addEdge(e *TopoEdge) {
	if e == nil || e.From == "" || e.To == "" || e.From == e.To {
		return
	}
	if _, ok := b.nodes[e.From]; !ok {
		return
	}
	if _, ok := b.nodes[e.To]; !ok {
		return
	}
	key := e.From + "->" + e.To + "|" + e.Kind
	if existing, ok := b.edges[key]; ok {
		if e.Label != "" && !strings.Contains(existing.Label, e.Label) {
			if existing.Label == "" {
				existing.Label = e.Label
			} else if len(existing.Label)+len(e.Label) < 42 {
				existing.Label += ", " + e.Label
			}
		}
		if e.Live {
			existing.Live = true
		}
		if e.Animated {
			existing.Animated = true
		}
		return
	}
	e.ID = key
	b.edges[key] = e
}

func (b *topoBuilder) refineLayers() {
	// If a service in Layer 2 calls another service in Layer 2 (e.g. replog-web -> replog-api),
	// push the callee to Layer 3 so edges flow cleanly left-to-right.
	for _, e := range b.edges {
		if e.Kind != "http" && e.Kind != "tcp" && e.Kind != "ws" && e.Kind != "systemd" {
			continue
		}
		src := b.nodes[e.From]
		dst := b.nodes[e.To]
		if src == nil || dst == nil {
			continue
		}
		if src.Kind == "service" && dst.Kind == "service" && src.Category == "app" && dst.Category == "app" {
			if src.Layer == 2 && dst.Layer == 2 {
				dst.Layer = 3
			}
		}
	}
	// Put backup services in Layer 5 so they sit right next to Layer 4 storage/DBs
	for _, n := range b.nodes {
		if n.Kind == "service" && n.Category == "ops" && n.Layer < 5 {
			n.Layer = 5
		}
	}
	// Propagate group from connected services to ungrouped domains/storage/timers
	for pass := 0; pass < 2; pass++ {
		for _, e := range b.edges {
			src := b.nodes[e.From]
			dst := b.nodes[e.To]
			if src == nil || dst == nil {
				continue
			}
			if (src.Group == "" || src.Group == "infra") && dst.Group != "" && dst.Group != "infra" && src.Kind != "proxy" && src.Kind != "database" {
				src.Group = dst.Group
			}
			if (dst.Group == "" || dst.Group == "infra") && src.Group != "" && src.Group != "infra" && dst.Kind != "proxy" && dst.Kind != "database" {
				dst.Group = src.Group
			}
		}
	}
}

func (b *topoBuilder) finalize(hostname string, demo bool) TopologyGraph {
	nodes := make([]TopoNode, 0, len(b.nodes))
	var summary TopologyCounts
	for _, n := range b.nodes {
		nodes = append(nodes, *n)
		switch n.Kind {
		case "service", "proxy", "system":
			summary.Services++
			if n.Status == "active" {
				summary.Active++
			} else if n.Status == "failed" {
				summary.Failed++
			}
		case "domain":
			summary.Domains++
		case "database", "storage":
			summary.Databases++
		case "timer":
			summary.Timers++
		}
	}
	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].Layer != nodes[j].Layer {
			return nodes[i].Layer < nodes[j].Layer
		}
		if nodes[i].Group != nodes[j].Group {
			return nodes[i].Group < nodes[j].Group
		}
		return nodes[i].Label < nodes[j].Label
	})

	edges := make([]TopoEdge, 0, len(b.edges))
	for _, e := range b.edges {
		edges = append(edges, *e)
	}
	sort.Slice(edges, func(i, j int) bool {
		return edges[i].ID < edges[j].ID
	})

	summary.TotalNodes = len(nodes)
	summary.Connections = len(edges)

	return TopologyGraph{
		Hostname:    hostname,
		GeneratedAt: time.Now().Unix(),
		Demo:        demo,
		Summary:     summary,
		Nodes:       nodes,
		Edges:       edges,
	}
}

/* ---------------- Node Builders ---------------- */

func buildPostgresNode(units []ServiceInfo, unitLivePorts map[string][]string) *TopoNode {
	var mainUnit ServiceInfo
	var totalMem int64
	var ports []string
	status := "inactive"
	subState := "dead"
	var activeSince int64
	var mainPID int

	for _, u := range units {
		totalMem += u.MemoryBytes
		ports = append(ports, unitLivePorts[u.Name]...)
		if mainUnit.Name == "" || u.Name == "postgresql.service" {
			mainUnit = u
		}
		if u.ActiveState == "active" {
			status = "active"
			subState = u.SubState
			if u.ActiveSince > 0 && (activeSince == 0 || u.ActiveSince < activeSince) {
				activeSince = u.ActiveSince
			}
			if u.MainPID > 0 {
				mainPID = u.MainPID
			}
		} else if status != "active" && u.ActiveState == "failed" {
			status = "failed"
			subState = u.SubState
		}
	}
	if len(ports) == 0 {
		ports = []string{"127.0.0.1:5432"}
	} else {
		ports = uniqueStrings(ports)
	}
	unitName := mainUnit.Name
	if unitName == "" {
		unitName = "postgresql.service"
	}
	return &TopoNode{
		ID:          "db:postgresql",
		Kind:        "database",
		Category:    "data",
		Layer:       4,
		Group:       "infra",
		Label:       "PostgreSQL",
		Subtitle:    unitName,
		Unit:        unitName,
		Status:      status,
		SubState:    subState,
		Tech:        "PostgreSQL",
		Ports:       ports,
		MemoryBytes: totalMem,
		PID:         mainPID,
		ActiveSince: activeSince,
		Description: nonEmpty(mainUnit.Description, "Bază de date relațională PostgreSQL"),
		Details: map[string]string{
			"unitate": unitName,
		},
	}
}

func buildServiceNode(svc ServiceInfo, pu *parsedUnit, ports []string) *TopoNode {
	kind := "service"
	category := "app"
	layer := 2

	isBackup := isBackupService(svc.Name, pu)
	switch {
	case isProxyService(svc.Name):
		kind = "proxy"
		category = "proxy"
		layer = 1
	case isSSHService(svc.Name):
		kind = "proxy"
		category = "proxy"
		layer = 1
	case isDatabaseService(svc.Name):
		kind = "database"
		category = "data"
		layer = 4
	case isBackup:
		kind = "service"
		category = "ops"
		layer = 5
	case !svc.IsCustom && !svc.Pinned:
		kind = "system"
		category = "system"
		layer = 2
	}

	group := inferGroupFromService(svc.ShortName, pu)
	if kind == "proxy" || kind == "system" {
		group = "infra"
	}
	if svc.IsSelf {
		group = "monitor"
	}

	tech := detectTech(svc, pu)
	var badges []string
	if svc.IsCustom {
		badges = append(badges, "custom")
	}
	if svc.IsSelf {
		badges = append(badges, "monitor")
	}
	if svc.IsCritical {
		badges = append(badges, "critic")
	}
	if strings.EqualFold(pu.Type, "oneshot") {
		badges = append(badges, "oneshot")
	}
	if strings.EqualFold(pu.IPAddressDeny, "any") || strings.EqualFold(pu.PrivateNetwork, "true") || strings.EqualFold(pu.PrivateNetwork, "yes") {
		badges = append(badges, "loopback-only")
	}
	if strings.EqualFold(pu.ProtectSystem, "strict") {
		badges = append(badges, "strict-fs")
	}

	details := map[string]string{
		"unitate": svc.Name,
	}
	if svc.UnitFileState != "" {
		details["pornire"] = svc.UnitFileState
	}
	if pu.User != "" {
		details["utilizator"] = pu.User
	}
	if pu.WorkDir != "" {
		details["director"] = pu.WorkDir
	}
	if len(pu.ExecStarts) > 0 {
		details["comanda"] = sanitizeExecStart(pu.ExecStarts[len(pu.ExecStarts)-1])
	}
	if pu.MemoryMax != "" {
		details["limita_ram"] = pu.MemoryMax
	}

	label := svc.Label
	if label == "" {
		label = svc.ShortName
	}

	return &TopoNode{
		ID:          "svc:" + svc.Name,
		Kind:        kind,
		Category:    category,
		Layer:       layer,
		Group:       group,
		Label:       label,
		Subtitle:    svc.Name,
		Unit:        svc.Name,
		Status:      normalizeServiceStatus(svc.ActiveState),
		SubState:    svc.SubState,
		Tech:        tech,
		Ports:       ports,
		MemoryBytes: svc.MemoryBytes,
		MemoryMax:   pu.MemoryMax,
		PID:         svc.MainPID,
		ActiveSince: svc.ActiveSince,
		User:        pu.User,
		WorkDir:     pu.WorkDir,
		Description: nonEmpty(svc.Description, pu.Description),
		Badges:      badges,
		IsCustom:    svc.IsCustom,
		IsCritical:  svc.IsCritical,
		IsSelf:      svc.IsSelf,
		Details:     details,
	}
}

/* ---------------- Unit File & Env Parsing ---------------- */

func (tc *TopologyCollector) parseUnitWithDropins(fragmentPath, unitName string) *parsedUnit {
	pu := &parsedUnit{
		Envs: make(map[string]string),
	}

	var files []string
	if fragmentPath != "" {
		files = append(files, fragmentPath)
	} else {
		files = append(files, filepath.Join(tc.SystemdDir, unitName))
	}

	dropinDir := filepath.Join(tc.SystemdDir, unitName+".d")
	if entries, err := os.ReadDir(dropinDir); err == nil {
		var confs []string
		for _, e := range entries {
			if !e.IsDir() && strings.HasSuffix(e.Name(), ".conf") {
				confs = append(confs, filepath.Join(dropinDir, e.Name()))
			}
		}
		sort.Strings(confs)
		files = append(files, confs...)
	}

	for _, path := range files {
		parseUnitFileInto(path, pu)
	}

	// Read EnvironmentFiles safely (we keep in-memory map ONLY for structural extraction; never serialized)
	for _, ef := range pu.EnvFiles {
		clean := strings.TrimPrefix(strings.TrimSpace(ef), "-")
		clean = unquote(clean)
		if clean == "" {
			continue
		}
		parseEnvFileInto(clean, pu.Envs)
	}

	return pu
}

func parseUnitFileInto(path string, pu *parsedUnit) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()

	section := ""
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = line[1 : len(line)-1]
			continue
		}
		idx := strings.IndexByte(line, '=')
		if idx <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:idx])
		val := strings.TrimSpace(line[idx+1:])

		switch section {
		case "Unit":
			switch key {
			case "Description":
				pu.Description = val
			case "After":
				pu.After = append(pu.After, strings.Fields(val)...)
			case "Wants":
				pu.Wants = append(pu.Wants, strings.Fields(val)...)
			case "Requires":
				pu.Requires = append(pu.Requires, strings.Fields(val)...)
			case "BindsTo":
				pu.BindsTo = append(pu.BindsTo, strings.Fields(val)...)
			case "PartOf":
				pu.PartOf = append(pu.PartOf, strings.Fields(val)...)
			}
		case "Service":
			switch key {
			case "Type":
				pu.Type = val
			case "User":
				pu.User = val
			case "WorkingDirectory":
				pu.WorkDir = unquote(val)
			case "ExecStart":
				if val == "" {
					pu.ExecStarts = nil
				} else {
					pu.ExecStarts = append(pu.ExecStarts, val)
				}
			case "Environment":
				parseSystemdEnvLine(val, pu.Envs)
			case "EnvironmentFile":
				pu.EnvFiles = append(pu.EnvFiles, val)
			case "StateDirectory":
				pu.StateDirs = append(pu.StateDirs, strings.Fields(val)...)
			case "ReadWritePaths":
				for _, p := range strings.Fields(val) {
					p = strings.TrimPrefix(p, "-")
					if p != "" {
						pu.ReadWritePaths = append(pu.ReadWritePaths, p)
					}
				}
			case "MemoryMax":
				pu.MemoryMax = val
			case "IPAddressDeny":
				pu.IPAddressDeny = val
			case "IPAddressAllow":
				pu.IPAddressAllow = val
			case "ProtectSystem":
				pu.ProtectSystem = val
			case "PrivateNetwork":
				pu.PrivateNetwork = val
			}
		case "Timer":
			switch key {
			case "OnCalendar":
				if val != "" {
					pu.OnCalendar = append(pu.OnCalendar, val)
				}
			case "OnUnitActiveSec":
				pu.OnUnitActiveSec = val
			case "Unit":
				pu.TargetUnit = val
			}
		}
	}
}

func parseSystemdEnvLine(val string, dst map[string]string) {
	// Tokenize respecting single/double quotes (systemd allows Environment="A=1" "B=2")
	tokens := splitShellTokens(val)
	for _, tok := range tokens {
		idx := strings.IndexByte(tok, '=')
		if idx <= 0 {
			continue
		}
		k := strings.TrimSpace(tok[:idx])
		v := strings.TrimSpace(tok[idx+1:])
		if k != "" {
			dst[k] = v
		}
	}
}

func parseEnvFileInto(path string, dst map[string]string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()

	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		idx := strings.IndexByte(line, '=')
		if idx <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:idx])
		v := unquote(strings.TrimSpace(line[idx+1:]))
		if k != "" {
			// Existing unit Environment= overrides or env file fills missing; either way fill if empty
			if _, exists := dst[k]; !exists {
				dst[k] = v
			}
		}
	}
}

/* ---------------- Caddyfile Discovery ---------------- */

func (tc *TopologyCollector) parseCaddyConfig() []caddySite {
	caddyEnv := tc.loadCaddyEnv()
	mainFile := filepath.Join(tc.CaddyDir, "Caddyfile")
	visited := make(map[string]bool)
	var sites []caddySite
	tc.parseCaddyFile(mainFile, caddyEnv, visited, &sites)
	return sites
}

func (tc *TopologyCollector) loadCaddyEnv() map[string]string {
	env := make(map[string]string)
	dropinDir := filepath.Join(tc.SystemdDir, "caddy.service.d")
	entries, err := os.ReadDir(dropinDir)
	if err != nil {
		return env
	}
	var confs []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".conf") {
			confs = append(confs, filepath.Join(dropinDir, e.Name()))
		}
	}
	sort.Strings(confs)

	pu := &parsedUnit{Envs: env}
	for _, c := range confs {
		parseUnitFileInto(c, pu)
	}
	for _, ef := range pu.EnvFiles {
		clean := unquote(strings.TrimPrefix(strings.TrimSpace(ef), "-"))
		if clean != "" {
			parseEnvFileInto(clean, env)
		}
	}
	return env
}

func resolveCaddyPlaceholders(s string, env map[string]string) string {
	return reCaddyPlaceholder.ReplaceAllStringFunc(s, func(match string) string {
		m := reCaddyPlaceholder.FindStringSubmatch(match)
		if len(m) < 2 {
			return match
		}
		if v, ok := env[m[1]]; ok && v != "" {
			return v
		}
		if len(m) >= 3 && m[2] != "" {
			return m[2]
		}
		return match
	})
}

func (tc *TopologyCollector) parseCaddyFile(path string, env map[string]string, visited map[string]bool, out *[]caddySite) {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	if visited[abs] {
		return
	}
	visited[abs] = true

	data, err := os.ReadFile(abs)
	if err != nil {
		return
	}

	type blockCtx struct {
		depth      int
		pathPrefix string
	}

	var current *caddySite
	var handleStack []blockCtx
	depth := 0
	dir := filepath.Dir(abs)

	sc := bufio.NewScanner(bytes.NewReader(data))
	for sc.Scan() {
		raw := sc.Text()
		line := stripCaddyComment(raw)
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}

		// Handle top-level `import <pattern>`
		if depth == 0 && strings.HasPrefix(line, "import ") {
			pattern := strings.TrimSpace(strings.TrimPrefix(line, "import "))
			pattern = unquote(pattern)
			if !filepath.IsAbs(pattern) {
				pattern = filepath.Join(dir, pattern)
			}
			matches, _ := filepath.Glob(pattern)
			sort.Strings(matches)
			for _, m := range matches {
				tc.parseCaddyFile(m, env, visited, out)
			}
			continue
		}

		opens := strings.Count(line, "{")
		closes := strings.Count(line, "}")

		if depth == 0 {
			resolved := resolveCaddyPlaceholders(line, env)
			if strings.HasSuffix(resolved, "{") && resolved != "{" {
				header := strings.TrimSpace(strings.TrimSuffix(resolved, "{"))
				// Ignore reusable snippets like (common)
				if !strings.HasPrefix(header, "(") {
					doms := parseCaddySiteDomains(header)
					if len(doms) > 0 {
						current = &caddySite{Domains: doms}
					}
				}
			}
		} else if current != nil {
			resolved := resolveCaddyPlaceholders(line, env)
			fields := strings.Fields(resolved)
			if len(fields) > 0 {
				switch fields[0] {
				case "handle", "handle_path":
					prefix := "/"
					if len(fields) >= 2 && fields[1] != "{" && !strings.HasPrefix(fields[1], "@") {
						prefix = fields[1]
					}
					if opens > closes {
						handleStack = append(handleStack, blockCtx{depth: depth + opens - closes, pathPrefix: prefix})
					}
				case "reverse_proxy":
					curPrefix := "/"
					if len(handleStack) > 0 {
						curPrefix = handleStack[len(handleStack)-1].pathPrefix
					}
					if len(fields) >= 3 && strings.HasPrefix(fields[1], "/") {
						curPrefix = fields[1]
					}
					for _, tok := range fields[1:] {
						if tok == "{" || strings.HasPrefix(tok, "@") || strings.HasPrefix(tok, "to") {
							continue
						}
						if host, port := parseCaddyUpstream(tok); port != "" {
							isWS := strings.Contains(strings.ToLower(curPrefix), "colyseus") || strings.Contains(strings.ToLower(curPrefix), "ws")
							current.Proxies = append(current.Proxies, caddyProxyRoute{
								PathPrefix: curPrefix,
								Host:       host,
								Port:       port,
								RawTarget:  tok,
								IsWS:       isWS,
							})
						}
					}
				case "root":
					curPrefix := "/"
					if len(handleStack) > 0 {
						curPrefix = handleStack[len(handleStack)-1].pathPrefix
					}
					rootPath := ""
					if len(fields) >= 3 && (fields[1] == "*" || strings.HasPrefix(fields[1], "/") || strings.HasPrefix(fields[1], "@")) {
						rootPath = unquote(fields[2])
					} else if len(fields) >= 2 {
						rootPath = unquote(fields[1])
					}
					if strings.HasPrefix(rootPath, "/") {
						resolvedPath, err := filepath.EvalSymlinks(rootPath)
						if err != nil {
							resolvedPath = rootPath
						}
						// Avoid duplicate same root within same site
						dup := false
						for _, ex := range current.Statics {
							if ex.Root == rootPath {
								dup = true
								break
							}
						}
						if !dup {
							current.Statics = append(current.Statics, caddyStaticRoute{
								PathPrefix: curPrefix,
								Root:       rootPath,
								Resolved:   resolvedPath,
							})
						}
					}
				}
			}
		}

		depth += opens - closes
		if depth <= 0 {
			if current != nil && (len(current.Proxies) > 0 || len(current.Statics) > 0) {
				*out = append(*out, *current)
			}
			current = nil
			handleStack = nil
			depth = 0
		} else {
			for len(handleStack) > 0 && depth < handleStack[len(handleStack)-1].depth {
				handleStack = handleStack[:len(handleStack)-1]
			}
		}
	}
}

func stripCaddyComment(line string) string {
	inQuote := false
	for i := 0; i < len(line); i++ {
		if line[i] == '"' {
			inQuote = !inQuote
		} else if line[i] == '#' && !inQuote {
			return line[:i]
		}
	}
	return line
}

func parseCaddySiteDomains(header string) []string {
	parts := strings.FieldsFunc(header, func(r rune) bool {
		return r == ',' || r == ' ' || r == '\t'
	})
	var doms []string
	for _, p := range parts {
		p = strings.TrimSpace(p)
		p = strings.TrimPrefix(p, "https://")
		p = strings.TrimPrefix(p, "http://")
		p = strings.TrimSuffix(p, "/")
		if p == "" || strings.HasPrefix(p, ":") {
			continue
		}
		doms = appendUnique(doms, p)
	}
	return doms
}

func parseCaddyUpstream(tok string) (host, port string) {
	m := reHostPort.FindStringSubmatch(tok)
	if len(m) != 3 {
		return "", ""
	}
	h := strings.Trim(m[1], "[]")
	if h == "" {
		h = "127.0.0.1"
	}
	return h, m[2]
}

/* ---------------- Live Sockets & Timers ---------------- */

func (tc *TopologyCollector) discoverListeners(ctx context.Context, pidToUnit map[int]string) []socketListener {
	c, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	out, err := exec.CommandContext(c, "ss", "-tulpnH").Output()
	if err != nil {
		return nil
	}

	var res []socketListener
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 5 {
			continue
		}
		proto := fields[0]
		if proto != "tcp" && proto != "udp" {
			continue
		}
		local := fields[4]
		bind, port := splitHostPortLoose(local)
		if port == "" {
			continue
		}

		var pids []int
		unit := ""
		if len(fields) >= 7 {
			rest := strings.Join(fields[6:], " ")
			for _, m := range reSSPID.FindAllStringSubmatch(rest, -1) {
				if pid, err := strconv.Atoi(m[1]); err == nil && pid > 0 {
					pids = append(pids, pid)
					if unit == "" {
						unit = resolvePIDToUnit(pid, pidToUnit)
					}
				}
			}
		}
		res = append(res, socketListener{
			Proto: proto,
			Bind:  bind,
			Port:  port,
			PIDs:  pids,
			Unit:  unit,
		})
	}
	return res
}

func (tc *TopologyCollector) discoverEstablishedLoopback(ctx context.Context, pidToUnit map[int]string) []socketConn {
	c, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	out, err := exec.CommandContext(c, "ss", "-tnpH", "state", "established").Output()
	if err != nil {
		return nil
	}

	var res []socketConn
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 5 {
			continue
		}
		// Some ss versions omit State column when `state established` is passed, others include it.
		offset := 0
		if fields[0] == "ESTAB" || fields[0] == "tcp" {
			offset = 1
			if fields[0] == "tcp" && len(fields) > 1 && fields[1] == "ESTAB" {
				offset = 2
			}
		}
		if len(fields) < offset+5 {
			continue
		}
		localIP, localPort := splitHostPortLoose(fields[offset+2])
		peerIP, peerPort := splitHostPortLoose(fields[offset+3])
		if !isLoopbackIP(localIP) || !isLoopbackIP(peerIP) {
			continue
		}
		rest := strings.Join(fields[offset+4:], " ")
		m := reSSPID.FindStringSubmatch(rest)
		if len(m) < 2 {
			continue
		}
		pid, err := strconv.Atoi(m[1])
		if err != nil || pid <= 0 {
			continue
		}
		unit := resolvePIDToUnit(pid, pidToUnit)
		if unit == "" {
			continue
		}
		res = append(res, socketConn{
			LocalIP:    localIP,
			LocalPort:  localPort,
			PeerIP:     peerIP,
			PeerPort:   peerPort,
			PID:        pid,
			ClientUnit: unit,
		})
	}
	return res
}

func resolvePIDToUnit(pid int, pidToUnit map[int]string) string {
	if u, ok := pidToUnit[pid]; ok {
		return u
	}
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/cgroup", pid))
	if err != nil {
		return ""
	}
	if m := reCgroupService.FindSubmatch(data); len(m) >= 2 {
		return string(m[1])
	}
	return ""
}

type discoveredTimer struct {
	Name        string
	TargetUnit  string
	Schedule    string
	Description string
	ActiveState string
	Next        string
	Last        string
}

func (tc *TopologyCollector) discoverTimers(ctx context.Context) []discoveredTimer {
	runtimeInfo := make(map[string]timerRuntime)
	if !tc.SkipExec {
		c, cancel := context.WithTimeout(ctx, 2*time.Second)
		out, err := exec.CommandContext(c, "systemctl", "list-timers", "--all", "--no-pager", "--no-legend").Output()
		cancel()
		if err == nil {
			sc := bufio.NewScanner(bytes.NewReader(out))
			for sc.Scan() {
				line := strings.TrimSpace(sc.Text())
				if line == "" {
					continue
				}
				fields := strings.Fields(line)
				// Last two fields are typically UNIT and ACTIVATES
				if len(fields) >= 2 {
					unit := fields[len(fields)-2]
					activates := fields[len(fields)-1]
					if strings.HasSuffix(unit, ".timer") {
						runtimeInfo[unit] = timerRuntime{
							Unit:      unit,
							Activates: activates,
						}
					}
				}
			}
		}
	}

	entries, err := os.ReadDir(tc.SystemdDir)
	if err != nil {
		return nil
	}

	var result []discoveredTimer
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".timer") {
			continue
		}
		pu := tc.parseUnitWithDropins(filepath.Join(tc.SystemdDir, e.Name()), e.Name())
		target := pu.TargetUnit
		if target == "" {
			if rt, ok := runtimeInfo[e.Name()]; ok && rt.Activates != "" {
				target = rt.Activates
			} else {
				target = strings.TrimSuffix(e.Name(), ".timer") + ".service"
			}
		}

		sched := strings.Join(pu.OnCalendar, ", ")
		if sched == "" && pu.OnUnitActiveSec != "" {
			sched = "la fiecare " + pu.OnUnitActiveSec
		}
		activeState := "active"
		if !tc.SkipExec {
			if _, ok := runtimeInfo[e.Name()]; !ok {
				activeState = "inactive"
			}
		}

		result = append(result, discoveredTimer{
			Name:        e.Name(),
			TargetUnit:  target,
			Schedule:    formatShortSchedule(sched),
			Description: pu.Description,
			ActiveState: activeState,
		})
	}
	return result
}

/* ---------------- Structural Extractors (Zero Secrets) ---------------- */

func extractConfiguredPorts(pu *parsedUnit) []string {
	var ports []string
	for _, key := range []string{"PORT", "API_PORT", "APP_PORT", "HTTP_PORT"} {
		if v, ok := pu.Envs[key]; ok {
			if _, err := strconv.Atoi(v); err == nil && v != "" {
				ports = appendUnique(ports, v)
			}
		}
	}
	for _, key := range []string{"LISTEN_ADDR", "BIND", "ADDR"} {
		if v, ok := pu.Envs[key]; ok {
			if _, p := splitHostPortLoose(v); p != "" {
				ports = appendUnique(ports, p)
			}
		}
	}
	for _, ex := range pu.ExecStarts {
		if m := reListenPortFlag.FindStringSubmatch(ex); len(m) == 3 {
			ports = appendUnique(ports, m[2])
		}
		if m := rePortFlag.FindStringSubmatch(ex); len(m) == 2 {
			ports = appendUnique(ports, m[1])
		}
	}
	return ports
}

func extractLocalUpstreamPorts(pu *parsedUnit) []string {
	var ports []string
	for k, v := range pu.Envs {
		uk := strings.ToUpper(k)
		// Skip own bind/listen variables and CORS origins
		if uk == "HOST" || uk == "PORT" || uk == "LISTEN_ADDR" || uk == "BIND" || strings.Contains(uk, "ORIGIN") {
			continue
		}
		for _, m := range reLocalURL.FindAllStringSubmatch(v, -1) {
			if len(m) >= 2 {
				ports = appendUnique(ports, m[1])
			}
		}
	}
	return ports
}

func detectPostgresDB(pu *parsedUnit) string {
	for _, v := range pu.Envs {
		lv := strings.ToLower(v)
		if strings.HasPrefix(lv, "postgres://") || strings.HasPrefix(lv, "postgresql://") {
			if u, err := url.Parse(v); err == nil {
				db := strings.TrimPrefix(u.Path, "/")
				if db != "" {
					return db
				}
				return "postgres"
			}
		}
	}
	if db := pu.Envs["PGDATABASE"]; db != "" {
		return db
	}
	if db := pu.Envs["POSTGRES_DB"]; db != "" {
		return db
	}
	return ""
}

type detectedStorage struct {
	Dir      string
	FileName string
	FullPath string
	Label    string
	Subtitle string
	Tech     string
}

func (tc *TopologyCollector) detectStorageDirs(pu *parsedUnit) []detectedStorage {
	byDir := make(map[string]*detectedStorage)

	addDir := func(dir, fileName, tech string) {
		dir = filepath.Clean(dir)
		if dir == "" || dir == "/" || dir == "/tmp" || dir == "/var/backups" || strings.HasPrefix(dir, "/var/backups/") {
			return
		}
		base := filepath.Base(dir)
		if ex, ok := byDir[dir]; ok {
			if tech == "SQLite" && ex.Tech != "SQLite" {
				ex.Tech = "SQLite"
				ex.Label = "SQLite · " + base
			}
			if fileName != "" && ex.FileName == "" {
				ex.FileName = fileName
				ex.Subtitle = fileName
				ex.FullPath = filepath.Join(dir, fileName)
			}
			return
		}
		label := "Date · " + base
		if tech == "SQLite" {
			label = "SQLite · " + base
		}
		sub := dir
		full := dir
		if fileName != "" {
			sub = fileName
			full = filepath.Join(dir, fileName)
		}
		byDir[dir] = &detectedStorage{
			Dir:      dir,
			FileName: fileName,
			FullPath: full,
			Label:    label,
			Subtitle: sub,
			Tech:     tech,
		}
	}

	// 1. Check env values ending in .db / .sqlite / .sqlite3
	for _, v := range pu.Envs {
		if strings.HasPrefix(v, "/") {
			lv := strings.ToLower(v)
			if strings.HasSuffix(lv, ".db") || strings.HasSuffix(lv, ".sqlite") || strings.HasSuffix(lv, ".sqlite3") {
				addDir(filepath.Dir(v), filepath.Base(v), "SQLite")
			}
		}
	}

	// 2. StateDirectory=foo -> /var/lib/foo
	for _, sd := range pu.StateDirs {
		if sd == "" {
			continue
		}
		dir := filepath.Join(tc.VarLibDir, sd)
		dbFile := findSQLiteFileInDir(dir)
		if dbFile != "" {
			addDir(dir, dbFile, "SQLite")
		} else {
			addDir(dir, "", "State Dir")
		}
	}

	// 3. ReadWritePaths=/var/lib/...
	for _, rwp := range pu.ReadWritePaths {
		if strings.HasPrefix(rwp, tc.VarLibDir+"/") {
			dbFile := findSQLiteFileInDir(rwp)
			if dbFile != "" {
				addDir(rwp, dbFile, "SQLite")
			} else {
				addDir(rwp, "", "State Dir")
			}
		}
	}

	// 4. --data-dir in ExecStart (e.g. service-monitor)
	for _, ex := range pu.ExecStarts {
		if m := reDataDirFlag.FindStringSubmatch(ex); len(m) == 2 && strings.HasPrefix(m[1], "/") {
			dbFile := findSQLiteFileInDir(m[1])
			if dbFile != "" {
				addDir(m[1], dbFile, "SQLite")
			} else {
				addDir(m[1], "", "JSON State")
			}
		}
	}

	res := make([]detectedStorage, 0, len(byDir))
	for _, st := range byDir {
		res = append(res, *st)
	}
	sort.Slice(res, func(i, j int) bool { return res[i].Dir < res[j].Dir })
	return res
}

func findSQLiteFileInDir(dir string) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		ln := strings.ToLower(e.Name())
		if strings.HasSuffix(ln, ".db") || strings.HasSuffix(ln, ".sqlite") || strings.HasSuffix(ln, ".sqlite3") {
			return e.Name()
		}
	}
	return ""
}

type externalAPI struct {
	Host      string
	Name      string
	EdgeLabel string
}

func detectExternalAPIs(pu *parsedUnit) []externalAPI {
	found := make(map[string]externalAPI)

	addHost := func(host string) {
		host = strings.ToLower(strings.TrimSpace(host))
		if host == "" || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".duckdns.org") ||
			strings.HasSuffix(host, ".sslip.io") || strings.Contains(host, "example.com") ||
			strings.Contains(host, "w3.org") || strings.Contains(host, "localhost") {
			return
		}
		name, edge := friendlyExternalName(host)
		found[host] = externalAPI{Host: host, Name: name, EdgeLabel: edge}
	}

	for k := range pu.Envs {
		uk := strings.ToUpper(k)
		if strings.Contains(uk, "TELEGRAM") {
			addHost("api.telegram.org")
		}
	}

	// Inspect small script file referenced in ExecStart (only .py/.sh up to 64KB)
	for _, ex := range pu.ExecStarts {
		for _, tok := range splitShellTokens(ex) {
			if !strings.HasPrefix(tok, "/") {
				continue
			}
			if !strings.HasSuffix(tok, ".py") && !strings.HasSuffix(tok, ".sh") {
				continue
			}
			info, err := os.Stat(tok)
			if err != nil || info.IsDir() || info.Size() > 64*1024 {
				continue
			}
			raw, err := os.ReadFile(tok)
			if err != nil {
				continue
			}
			for _, m := range reExtHTTPS.FindAllSubmatch(raw, 20) {
				if len(m) >= 2 {
					addHost(string(m[1]))
				}
			}
		}
	}

	res := make([]externalAPI, 0, len(found))
	for _, v := range found {
		res = append(res, v)
	}
	sort.Slice(res, func(i, j int) bool { return res[i].Host < res[j].Host })
	return res
}

func friendlyExternalName(host string) (name, edge string) {
	switch host {
	case "api.telegram.org":
		return "Telegram Bot API", "Telegram Bot"
	case "api.open-meteo.com":
		return "Open-Meteo API", "meteo HTTPS"
	case "open.er-api.com":
		return "Open ER-API", "curs valutar"
	case "api.coingecko.com":
		return "CoinGecko API", "prețuri crypto"
	default:
		return host, "HTTPS API"
	}
}

func scriptMentionsPostgres(pu *parsedUnit) bool {
	for _, ex := range pu.ExecStarts {
		low := strings.ToLower(ex)
		if strings.Contains(low, "pg_dump") || strings.Contains(low, "postgres") {
			return true
		}
		for _, tok := range splitShellTokens(ex) {
			if !strings.HasPrefix(tok, "/") {
				continue
			}
			info, err := os.Stat(tok)
			if err != nil || info.IsDir() || info.Size() > 64*1024 {
				continue
			}
			raw, err := os.ReadFile(tok)
			if err == nil {
				s := strings.ToLower(string(raw))
				if strings.Contains(s, "pg_dump") || strings.Contains(s, "postgresql") {
					return true
				}
			}
		}
	}
	return false
}

func inferBackupTargetService(name string, pu *parsedUnit, selected map[string]ServiceInfo) string {
	for _, dep := range pu.After {
		if _, ok := selected[dep]; ok && !isInfraService(dep) {
			return dep
		}
	}
	stem := strings.TrimSuffix(name, ".service")
	stem = strings.TrimSuffix(stem, "-backup")
	if stem != "" {
		if _, ok := selected[stem+".service"]; ok {
			return stem + ".service"
		}
		for k := range selected {
			if strings.HasPrefix(k, stem+"-") && k != name {
				return k
			}
		}
	}
	return ""
}

/* ---------------- Classification Helpers ---------------- */

func isPostgresUnit(name string) bool {
	return name == "postgresql.service" || strings.HasPrefix(name, "postgresql@")
}

func isProxyService(name string) bool {
	return name == "caddy.service" || name == "nginx.service" || name == "apache2.service" || name == "haproxy.service" || name == "traefik.service"
}

func isSSHService(name string) bool {
	return name == "ssh.service" || name == "sshd.service"
}

func isDatabaseService(name string) bool {
	return isPostgresUnit(name) || strings.HasPrefix(name, "redis") || name == "mariadb.service" || name == "mysql.service" || name == "mongod.service"
}

func isInfraService(name string) bool {
	return isProxyService(name) || isSSHService(name) || isDatabaseService(name) ||
		name == "docker.service" || name == "tailscaled.service" || name == "fail2ban.service"
}

func isBackupService(name string, pu *parsedUnit) bool {
	low := strings.ToLower(name)
	if strings.Contains(low, "backup") {
		return true
	}
	for _, ex := range pu.ExecStarts {
		if strings.Contains(strings.ToLower(ex), "backup") {
			return true
		}
	}
	return false
}

func isNoisySystemUnit(name string) bool {
	prefixes := []string{
		"systemd-", "dbus", "getty@", "serial-getty@", "user@", "polkit",
		"accounts-daemon", "udisks2", "ModemManager", "multipathd", "iscsid",
		"rpcbind", "irqbalance", "rsyslog", "unattended-upgrades", "networkd-dispatcher",
		"snap.", "snapd", "cloud-", "oracle-", "oci-", "apt-", "dpkg-", "fstrim",
		"man-db", "logrotate", "ua-", "esm-",
	}
	for _, p := range prefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

func findProxyUnit(selected map[string]ServiceInfo) string {
	for _, cand := range []string{"caddy.service", "nginx.service", "traefik.service"} {
		if _, ok := selected[cand]; ok {
			return cand
		}
	}
	return ""
}

func detectTech(svc ServiceInfo, pu *parsedUnit) string {
	execAll := strings.ToLower(strings.Join(pu.ExecStarts, " "))
	desc := strings.ToLower(svc.Description + " " + pu.Description)
	wd := strings.ToLower(pu.WorkDir)

	switch {
	case isProxyService(svc.Name):
		if strings.HasPrefix(svc.Name, "caddy") {
			return "Caddy"
		}
		return "Reverse Proxy"
	case isSSHService(svc.Name):
		return "OpenSSH"
	case svc.IsSelf:
		return "Go"
	case strings.Contains(execAll, "next") || strings.Contains(wd, ".next") || strings.Contains(desc, "next.js"):
		return "Next.js"
	case strings.Contains(desc, "colyseus"):
		return "Colyseus / Node.js"
	case strings.Contains(execAll, "gunicorn"):
		return "Python / Gunicorn"
	case strings.Contains(execAll, "uvicorn"):
		return "Python / Uvicorn"
	case strings.Contains(execAll, "python"):
		return "Python"
	case strings.Contains(execAll, "node"):
		return "Node.js"
	case isBackupService(svc.Name, pu):
		return "Backup"
	case strings.EqualFold(pu.Type, "oneshot"):
		return "Oneshot"
	default:
		return "Service"
	}
}

func inferGroupFromService(shortName string, pu *parsedUnit) string {
	s := strings.ToLower(shortName)
	for _, suf := range []string{"-listener", "-backup", "-api", "-web", "-worker", "-server", "-client", "-cron"} {
		if strings.HasSuffix(s, suf) && len(s) > len(suf) {
			s = strings.TrimSuffix(s, suf)
			break
		}
	}
	if s == "service-monitor" || s == "monitor" {
		return "monitor"
	}
	return s
}

func inferGroupFromDomain(domain string) string {
	d := strings.ToLower(domain)
	first := strings.Split(d, ".")[0]
	first = strings.Split(first, "-")[0]
	return first
}

func inferGroupFromPath(p string) string {
	parts := strings.Split(filepath.Clean(p), "/")
	for i := 0; i < len(parts); i++ {
		if (parts[i] == "opt" || parts[i] == "www" || parts[i] == "lib") && i+1 < len(parts) {
			cand := parts[i+1]
			if cand != "" && cand != "current" {
				return strings.TrimSuffix(cand, "-api")
			}
		}
	}
	return ""
}

func referencesUnit(pu *parsedUnit, prefix string) bool {
	all := append([]string{}, pu.After...)
	all = append(all, pu.Wants...)
	all = append(all, pu.Requires...)
	all = append(all, pu.BindsTo...)
	for _, u := range all {
		if strings.HasPrefix(strings.ToLower(u), prefix) {
			return true
		}
	}
	return false
}

func normalizeServiceStatus(state string) string {
	switch state {
	case "active":
		return "active"
	case "failed":
		return "failed"
	case "activating", "deactivating", "reloading":
		return "transition"
	default:
		return "inactive"
	}
}

func sanitizeExecStart(cmd string) string {
	toks := splitShellTokens(cmd)
	for i, t := range toks {
		lt := strings.ToLower(t)
		if strings.Contains(lt, "password=") || strings.Contains(lt, "token=") || strings.Contains(lt, "secret=") {
			if idx := strings.IndexByte(t, '='); idx > 0 {
				toks[i] = t[:idx+1] + "***"
			}
		}
	}
	res := strings.Join(toks, " ")
	if len(res) > 120 {
		return res[:117] + "..."
	}
	return res
}

func formatShortSchedule(s string) string {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "*-*-* ")
	return s
}

func formatPortLabel(bind, port string) string {
	if bind == "" || bind == "*" || bind == "0.0.0.0" || bind == "::" {
		return ":" + port
	}
	return bind + ":" + port
}

func splitHostPortLoose(s string) (host, port string) {
	s = strings.TrimSpace(s)
	idx := strings.LastIndexByte(s, ':')
	if idx < 0 || idx == len(s)-1 {
		return s, ""
	}
	p := s[idx+1:]
	if _, err := strconv.Atoi(p); err != nil {
		return s, ""
	}
	h := strings.Trim(s[:idx], "[]")
	return h, p
}

func isLoopbackIP(ip string) bool {
	return ip == "127.0.0.1" || ip == "::1" || ip == "::ffff:127.0.0.1" || strings.HasPrefix(ip, "127.")
}

func hasPort(ports []string, port string) bool {
	for _, p := range ports {
		if p == port || strings.HasSuffix(p, ":"+port) {
			return true
		}
	}
	return false
}

func appendUniquePort(ports []string, raw string) []string {
	_, p := splitHostPortLoose(raw)
	if p == "" {
		p = raw
		raw = "127.0.0.1:" + p
	}
	if hasPort(ports, p) {
		return ports
	}
	return append(ports, raw)
}

func appendUnique(slice []string, item string) []string {
	if item == "" {
		return slice
	}
	for _, s := range slice {
		if s == item {
			return slice
		}
	}
	return append(slice, item)
}

func uniqueStrings(in []string) []string {
	var out []string
	for _, s := range in {
		out = appendUnique(out, s)
	}
	return out
}

func nonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

func unquote(s string) string {
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return s[1 : len(s)-1]
		}
	}
	return s
}

func splitShellTokens(s string) []string {
	var out []string
	var cur strings.Builder
	var quote byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			} else {
				cur.WriteByte(c)
			}
			continue
		}
		if c == '"' || c == '\'' {
			quote = c
			continue
		}
		if c == ' ' || c == '\t' {
			if cur.Len() > 0 {
				out = append(out, cur.String())
				cur.Reset()
			}
			continue
		}
		cur.WriteByte(c)
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out
}
