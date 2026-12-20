package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var validUnitRe = regexp.MustCompile(`^[a-zA-Z0-9@_.\-]+\.service$`)

var criticalUnits = map[string]bool{
	"ssh.service":              true,
	"sshd.service":             true,
	"systemd-networkd.service": true,
	"networking.service":       true,
	"systemd-resolved.service": true,
	"systemd-journald.service": true,
	"dbus.service":             true,
}

type ServiceInfo struct {
	Name          string `json:"name"`
	ShortName     string `json:"short_name"`
	Description   string `json:"description"`
	LoadState     string `json:"load_state"`
	ActiveState   string `json:"active_state"`
	SubState      string `json:"sub_state"`
	UnitFileState string `json:"unit_file_state"`
	MainPID       int    `json:"main_pid"`
	MemoryBytes   int64  `json:"memory_bytes"`
	ActiveSince   int64  `json:"active_since"`
	FragmentPath  string `json:"fragment_path"`
	IsCustom      bool   `json:"is_custom"`
	IsCritical    bool   `json:"is_critical"`
	IsSelf        bool   `json:"is_self"`
	Pinned        bool   `json:"pinned"`
	Label         string `json:"label,omitempty"`
}

type SystemdProvider interface {
	ListServices(ctx context.Context) ([]ServiceInfo, error)
	Action(ctx context.Context, unit, action string) error
	Logs(ctx context.Context, unit string, lines int) (string, error)
}

func ValidateUnitName(unit string) error {
	if len(unit) == 0 || len(unit) > 128 {
		return errors.New("nume serviciu invalid")
	}
	if strings.Contains(unit, "..") || !validUnitRe.MatchString(unit) {
		return errors.New("nume serviciu invalid")
	}
	return nil
}

func ValidateAction(action string) error {
	switch action {
	case "start", "stop", "restart":
		return nil
	default:
		return errors.New("acțiune invalidă (permise: start, stop, restart)")
	}
}

type RealSystemdProvider struct {
	selfUnit string
	useSudo  string // "auto", "always", "never"
}

func NewRealSystemdProvider(selfUnit, useSudo string) *RealSystemdProvider {
	if selfUnit == "" {
		selfUnit = "service-monitor.service"
	}
	if useSudo == "" {
		useSudo = "auto"
	}
	return &RealSystemdProvider{
		selfUnit: selfUnit,
		useSudo:  strings.ToLower(useSudo),
	}
}

func (p *RealSystemdProvider) shouldSudoForWrite() bool {
	if p.useSudo == "never" {
		return false
	}
	if p.useSudo == "always" {
		return true
	}
	return os.Geteuid() != 0
}

func (p *RealSystemdProvider) runCmd(ctx context.Context, useSudo bool, name string, args ...string) (string, string, error) {
	var cmd *exec.Cmd
	if useSudo {
		fullArgs := append([]string{"-n", name}, args...)
		cmd = exec.CommandContext(ctx, "sudo", fullArgs...)
	} else {
		cmd = exec.CommandContext(ctx, name, args...)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func (p *RealSystemdProvider) ListServices(ctx context.Context) ([]ServiceInfo, error) {
	servicesMap := make(map[string]*ServiceInfo)

	// 1. Loaded units
	out, stderr, err := p.runCmd(ctx, false, "systemctl", "list-units", "--type=service", "--all", "--no-pager", "--no-legend", "--plain")
	if err != nil {
		return nil, fmt.Errorf("eroare systemctl list-units: %s (%v)", strings.TrimSpace(stderr), err)
	}
	parseListUnits(out, servicesMap)

	// 2. Unit files (includes disabled / inactive services not yet loaded in memory)
	ufOut, _, ufErr := p.runCmd(ctx, false, "systemctl", "list-unit-files", "--type=service", "--no-pager", "--no-legend")
	if ufErr == nil {
		parseListUnitFiles(ufOut, servicesMap)
	}

	// Collect all valid unit names for batched `systemctl show`
	names := make([]string, 0, len(servicesMap))
	for name := range servicesMap {
		if ValidateUnitName(name) == nil {
			names = append(names, name)
		}
	}
	sort.Strings(names)

	// 3. Enrich with MemoryCurrent, MainPID, ActiveEnterTimestamp, FragmentPath in batches
	const batchSize = 60
	props := "Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,MemoryCurrent,ActiveEnterTimestamp,FragmentPath"
	for i := 0; i < len(names); i += batchSize {
		end := i + batchSize
		if end > len(names) {
			end = len(names)
		}
		args := make([]string, 0, 3+end-i)
		args = append(args, "show", "--property="+props, "--")
		args = append(args, names[i:end]...)

		showOut, _, showErr := p.runCmd(ctx, false, "systemctl", args...)
		if showErr == nil {
			applySystemctlShow(showOut, servicesMap)
		}
	}

	result := make([]ServiceInfo, 0, len(servicesMap))
	for _, svc := range servicesMap {
		svc.ShortName = strings.TrimSuffix(svc.Name, ".service")
		svc.IsCustom = strings.HasPrefix(svc.FragmentPath, "/etc/systemd/system/")
		svc.IsCritical = criticalUnits[svc.Name]
		svc.IsSelf = svc.Name == p.selfUnit
		result = append(result, *svc)
	}

	sortServices(result)
	return result, nil
}

func (p *RealSystemdProvider) Action(ctx context.Context, unit, action string) error {
	if err := ValidateUnitName(unit); err != nil {
		return err
	}
	if err := ValidateAction(action); err != nil {
		return err
	}

	useSudo := p.shouldSudoForWrite()
	_, stderr, err := p.runCmd(ctx, useSudo, "systemctl", action, unit)
	if err != nil {
		msg := strings.TrimSpace(stderr)
		lower := strings.ToLower(msg)
		if strings.Contains(lower, "password is required") ||
			strings.Contains(lower, "interactive authentication") ||
			strings.Contains(lower, "access denied") ||
			strings.Contains(lower, "permission denied") {
			return fmt.Errorf("permisiuni insuficiente pentru `systemctl %s %s`. Rulează serviciul prin systemd ca root (vezi install-service.sh) sau configurează sudoers NOPASSWD. Detaliu: %s", action, unit, msg)
		}
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("comanda `systemctl %s %s` a eșuat: %s", action, unit, msg)
	}
	return nil
}

func (p *RealSystemdProvider) Logs(ctx context.Context, unit string, lines int) (string, error) {
	if err := ValidateUnitName(unit); err != nil {
		return "", err
	}
	if lines < 10 {
		lines = 10
	}
	if lines > 500 {
		lines = 500
	}

	args := []string{"-u", unit, "-n", strconv.Itoa(lines), "--no-pager", "--output=short-iso"}
	out, stderr, err := p.runCmd(ctx, false, "journalctl", args...)
	if err != nil && p.shouldSudoForWrite() {
		out2, stderr2, err2 := p.runCmd(ctx, true, "journalctl", args...)
		if err2 == nil {
			return out2, nil
		}
		if stderr2 != "" {
			stderr = stderr2
		}
		err = err2
	}
	if err != nil {
		msg := strings.TrimSpace(stderr)
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("nu s-au putut citi logurile: %s", msg)
	}
	return out, nil
}

func parseListUnits(out string, m map[string]*ServiceInfo) {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		name := fields[0]
		if !strings.HasSuffix(name, ".service") || strings.HasSuffix(name, "@.service") {
			continue
		}
		desc := ""
		if len(fields) > 4 {
			desc = strings.Join(fields[4:], " ")
		}
		m[name] = &ServiceInfo{
			Name:        name,
			LoadState:   fields[1],
			ActiveState: fields[2],
			SubState:    fields[3],
			Description: desc,
		}
	}
}

func parseListUnitFiles(out string, m map[string]*ServiceInfo) {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		name := fields[0]
		state := fields[1]
		if !strings.HasSuffix(name, ".service") || strings.HasSuffix(name, "@.service") {
			continue
		}
		if existing, ok := m[name]; ok {
			existing.UnitFileState = state
		} else if state == "enabled" || state == "disabled" {
			m[name] = &ServiceInfo{
				Name:          name,
				LoadState:     "loaded",
				ActiveState:   "inactive",
				SubState:      "dead",
				UnitFileState: state,
			}
		}
	}
}

func applySystemctlShow(out string, m map[string]*ServiceInfo) {
	blocks := strings.Split(out, "\n\n")
	for _, block := range blocks {
		block = strings.TrimSpace(block)
		if block == "" {
			continue
		}
		props := make(map[string]string, 10)
		for _, line := range strings.Split(block, "\n") {
			idx := strings.IndexByte(line, '=')
			if idx <= 0 {
				continue
			}
			props[line[:idx]] = line[idx+1:]
		}
		id := props["Id"]
		if id == "" {
			continue
		}
		svc, ok := m[id]
		if !ok {
			continue
		}
		if v := props["Description"]; v != "" {
			svc.Description = v
		}
		if v := props["LoadState"]; v != "" {
			svc.LoadState = v
		}
		if v := props["ActiveState"]; v != "" {
			svc.ActiveState = v
		}
		if v := props["SubState"]; v != "" {
			svc.SubState = v
		}
		if v := props["UnitFileState"]; v != "" {
			svc.UnitFileState = v
		}
		if v := props["FragmentPath"]; v != "" {
			svc.FragmentPath = v
		}
		if v := props["MainPID"]; v != "" {
			if pid, err := strconv.Atoi(v); err == nil && pid > 0 {
				svc.MainPID = pid
			}
		}
		if v := props["MemoryCurrent"]; v != "" && v != "[not set]" {
			if mem, err := strconv.ParseUint(v, 10, 64); err == nil && mem < (1<<62) {
				svc.MemoryBytes = int64(mem)
			}
		}
		if v := props["ActiveEnterTimestamp"]; v != "" && svc.ActiveState == "active" {
			if ts := parseSystemdTime(v); ts > 0 {
				svc.ActiveSince = ts
			}
		}
	}
}

func parseSystemdTime(s string) int64 {
	s = strings.TrimSpace(s)
	if s == "" || s == "n/a" {
		return 0
	}
	if strings.HasPrefix(s, "@") {
		if sec, err := strconv.ParseInt(s[1:], 10, 64); err == nil {
			return sec
		}
	}
	layouts := []string{
		"Mon 2006-01-02 15:04:05 MST",
		"Mon 2006-01-02 15:04:05 -0700",
		"2006-01-02 15:04:05 MST",
		time.RFC3339,
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.Unix()
		}
	}
	return 0
}

func sortServices(list []ServiceInfo) {
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a.Pinned != b.Pinned {
			return a.Pinned
		}
		if a.IsCustom != b.IsCustom {
			return a.IsCustom
		}
		pa, pb := statePriority(a.ActiveState), statePriority(b.ActiveState)
		if pa != pb {
			return pa < pb
		}
		return a.Name < b.Name
	})
}

func statePriority(state string) int {
	switch state {
	case "failed":
		return 0
	case "active":
		return 1
	case "activating", "reloading", "deactivating":
		return 2
	default:
		return 3
	}
}

// DemoSystemdProvider provides realistic in-memory systemd services for testing & preview.
type DemoSystemdProvider struct {
	mu       sync.Mutex
	services map[string]*ServiceInfo
	logs     map[string][]string
}

func NewDemoSystemdProvider() *DemoSystemdProvider {
	now := time.Now().Unix()
	initial := []*ServiceInfo{
		{
			Name:          "car-boss.service",
			ShortName:     "car-boss",
			Description:   "Car Boss API & Web App",
			LoadState:     "loaded",
			ActiveState:   "active",
			SubState:      "running",
			UnitFileState: "enabled",
			MainPID:       1420,
			MemoryBytes:   64 * 1024 * 1024,
			ActiveSince:   now - 86400*4 - 3200,
			FragmentPath:  "/etc/systemd/system/car-boss.service",
			IsCustom:      true,
		},
		{
			Name:          "telegram-notifier.service",
			ShortName:     "telegram-notifier",
			Description:   "Telegram Notifier Worker",
			LoadState:     "loaded",
			ActiveState:   "active",
			SubState:      "running",
			UnitFileState: "enabled",
			MainPID:       1892,
			MemoryBytes:   28 * 1024 * 1024,
			ActiveSince:   now - 86400*2,
			FragmentPath:  "/etc/systemd/system/telegram-notifier.service",
			IsCustom:      true,
		},
		{
			Name:          "saniuta.service",
			ShortName:     "saniuta",
			Description:   "Saniuta Backend Service",
			LoadState:     "loaded",
			ActiveState:   "failed",
			SubState:      "failed",
			UnitFileState: "enabled",
			MainPID:       0,
			MemoryBytes:   0,
			ActiveSince:   0,
			FragmentPath:  "/etc/systemd/system/saniuta.service",
			IsCustom:      true,
		},
		{
			Name:          "masinute.service",
			ShortName:     "masinute",
			Description:   "Masinute App Service",
			LoadState:     "loaded",
			ActiveState:   "inactive",
			SubState:      "dead",
			UnitFileState: "disabled",
			MainPID:       0,
			MemoryBytes:   0,
			ActiveSince:   0,
			FragmentPath:  "/etc/systemd/system/masinute.service",
			IsCustom:      true,
		},
		{
			Name:          "service-monitor.service",
			ShortName:     "service-monitor",
			Description:   "Personal Systemd Monitor",
			LoadState:     "loaded",
			ActiveState:   "active",
			SubState:      "running",
			UnitFileState: "enabled",
			MainPID:       os.Getpid(),
			MemoryBytes:   12 * 1024 * 1024,
			ActiveSince:   now - 600,
			FragmentPath:  "/etc/systemd/system/service-monitor.service",
			IsCustom:      true,
			IsSelf:        true,
		},
		{
			Name:          "caddy.service",
			ShortName:     "caddy",
			Description:   "Caddy Reverse Proxy",
			LoadState:     "loaded",
			ActiveState:   "active",
			SubState:      "running",
			UnitFileState: "enabled",
			MainPID:       901,
			MemoryBytes:   35 * 1024 * 1024,
			ActiveSince:   now - 86400*12,
			FragmentPath:  "/lib/systemd/system/caddy.service",
		},
		{
			Name:          "ssh.service",
			ShortName:     "ssh",
			Description:   "OpenBSD Secure Shell server",
			LoadState:     "loaded",
			ActiveState:   "active",
			SubState:      "running",
			UnitFileState: "enabled",
			MainPID:       712,
			MemoryBytes:   9 * 1024 * 1024,
			ActiveSince:   now - 86400*12,
			FragmentPath:  "/lib/systemd/system/ssh.service",
			IsCritical:    true,
		},
	}

	m := make(map[string]*ServiceInfo, len(initial))
	logs := make(map[string][]string, len(initial))
	ts := time.Now().Format("2006-01-02T15:04:05+0000")
	for _, s := range initial {
		m[s.Name] = s
		logs[s.Name] = []string{
			fmt.Sprintf("%s tren systemd[1]: Started %s.", ts, s.Description),
			fmt.Sprintf("%s tren %s[%d]: Service initialized and listening.", ts, s.ShortName, s.MainPID),
		}
	}
	logs["saniuta.service"] = append(logs["saniuta.service"],
		fmt.Sprintf("%s tren saniuta[2201]: ERROR connection timeout to upstream", ts),
		fmt.Sprintf("%s tren systemd[1]: saniuta.service: Main process exited, code=exited, status=1/FAILURE", ts),
	)

	return &DemoSystemdProvider{services: m, logs: logs}
}

func (d *DemoSystemdProvider) ListServices(ctx context.Context) ([]ServiceInfo, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]ServiceInfo, 0, len(d.services))
	for _, s := range d.services {
		cp := *s
		out = append(out, cp)
	}
	sortServices(out)
	return out, nil
}

func (d *DemoSystemdProvider) Action(ctx context.Context, unit, action string) error {
	if err := ValidateUnitName(unit); err != nil {
		return err
	}
	if err := ValidateAction(action); err != nil {
		return err
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	svc, ok := d.services[unit]
	if !ok {
		return fmt.Errorf("serviciul %s nu a fost găsit", unit)
	}
	ts := time.Now().Format("2006-01-02T15:04:05+0000")
	switch action {
	case "start":
		svc.ActiveState = "active"
		svc.SubState = "running"
		svc.MainPID = 3000 + int(time.Now().Unix()%900)
		svc.MemoryBytes = 24 * 1024 * 1024
		svc.ActiveSince = time.Now().Unix()
		d.logs[unit] = append(d.logs[unit], fmt.Sprintf("%s tren systemd[1]: Started %s.", ts, svc.Description))
	case "stop":
		svc.ActiveState = "inactive"
		svc.SubState = "dead"
		svc.MainPID = 0
		svc.MemoryBytes = 0
		svc.ActiveSince = 0
		d.logs[unit] = append(d.logs[unit], fmt.Sprintf("%s tren systemd[1]: Stopped %s.", ts, svc.Description))
	case "restart":
		svc.ActiveState = "active"
		svc.SubState = "running"
		svc.MainPID = 3000 + int(time.Now().Unix()%900)
		svc.MemoryBytes = 26 * 1024 * 1024
		svc.ActiveSince = time.Now().Unix()
		d.logs[unit] = append(d.logs[unit], fmt.Sprintf("%s tren systemd[1]: Restarted %s.", ts, svc.Description))
	}
	return nil
}

func (d *DemoSystemdProvider) Logs(ctx context.Context, unit string, lines int) (string, error) {
	if err := ValidateUnitName(unit); err != nil {
		return "", err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	entries, ok := d.logs[unit]
	if !ok {
		return "", fmt.Errorf("serviciul %s nu a fost găsit", unit)
	}
	if lines < len(entries) && lines > 0 {
		entries = entries[len(entries)-lines:]
	}
	return strings.Join(entries, "\n") + "\n", nil
}
