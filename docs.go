package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	maxDocFileBytes = 1 << 20 // 1 MiB
	maxScanDepth    = 4
	maxTotalDocs    = 300
)

var validDocIDRe = regexp.MustCompile(`^[a-f0-9]{16}$`)

type DocMeta struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	Filename   string `json:"filename"`
	Path       string `json:"path"`
	RelPath    string `json:"rel_path"`
	Group      string `json:"group"`
	GroupLabel string `json:"group_label"`
	Unit       string `json:"unit,omitempty"`
	Status     string `json:"status,omitempty"`
	SizeBytes  int64  `json:"size_bytes"`
	ModTime    int64  `json:"mod_time"`
	Excerpt    string `json:"excerpt,omitempty"`
	WordCount  int    `json:"word_count"`
}

type DocGroup struct {
	ID        string    `json:"id"`
	Label     string    `json:"label"`
	Unit      string    `json:"unit,omitempty"`
	Status    string    `json:"status,omitempty"`
	IsService bool      `json:"is_service"`
	DocCount  int       `json:"doc_count"`
	Docs      []DocMeta `json:"docs"`
}

type DocsIndexResponse struct {
	Hostname    string     `json:"hostname"`
	Demo        bool       `json:"demo"`
	TotalDocs   int        `json:"total_docs"`
	TotalGroups int        `json:"total_groups"`
	GeneratedAt int64      `json:"generated_at"`
	Groups      []DocGroup `json:"groups"`
}

type DocContentResponse struct {
	Doc     DocMeta `json:"doc"`
	Content string  `json:"content"`
}

type indexedDoc struct {
	meta      DocMeta
	canonPath string
	demoBody  string
	isDemo    bool
}

type docCandidate struct {
	displayPath string
	canonPath   string
	root        string
	size        int64
	modTime     int64
}

type DocsCollector struct {
	SystemdDir string
	ScanRoots  []string
	ExtraRoots []string
	SelfDir    string

	mu    sync.RWMutex
	index map[string]indexedDoc
}

func NewDocsCollector(extraDirs []string) *DocsCollector {
	selfDir := ""
	if exe, err := os.Executable(); err == nil {
		selfDir = filepath.Dir(exe)
	}
	roots := []string{"/opt", "/srv", "/var/www"}
	if homes, err := os.ReadDir("/home"); err == nil {
		for _, h := range homes {
			if h.IsDir() && !strings.HasPrefix(h.Name(), ".") {
				roots = append(roots, filepath.Join("/home", h.Name()))
			}
		}
	}
	var cleanedExtra []string
	for _, d := range extraDirs {
		d = strings.TrimSpace(d)
		if d != "" {
			cleanedExtra = append(cleanedExtra, filepath.Clean(d))
		}
	}
	return &DocsCollector{
		SystemdDir: "/etc/systemd/system",
		ScanRoots:  roots,
		ExtraRoots: cleanedExtra,
		SelfDir:    selfDir,
		index:      make(map[string]indexedDoc),
	}
}

func (dc *DocsCollector) BuildIndex(ctx context.Context, services []ServiceInfo, demo bool) DocsIndexResponse {
	if demo {
		return dc.buildDemoIndex(services)
	}

	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "localhost"
	}

	// Build service directory and group mappings
	type svcGroupInfo struct {
		group     string
		label     string
		unit      string
		status    string
		isService bool
		priority  int
	}

	groupInfo := make(map[string]*svcGroupInfo)
	type dirMapping struct {
		dir   string
		group string
	}
	var dirMappings []dirMapping
	var serviceScanDirs []string

	tc := &TopologyCollector{SystemdDir: dc.SystemdDir}

	for _, svc := range services {
		if !svc.IsCustom && !svc.Pinned && !isInfraService(svc.Name) {
			continue
		}
		pu := tc.parseUnitWithDropins(svc.FragmentPath, svc.Name)
		grp := inferGroupFromService(svc.ShortName, pu)
		if grp == "" {
			grp = strings.ToLower(svc.ShortName)
		}
		label := svc.Label
		if label == "" {
			label = prettyGroupLabel(grp)
		}
		prio := serviceRepPriority(svc, pu)
		if cur, ok := groupInfo[grp]; !ok || prio < cur.priority {
			groupInfo[grp] = &svcGroupInfo{
				group:     grp,
				label:     label,
				unit:      svc.Name,
				status:    normalizeServiceStatus(svc.ActiveState),
				isService: true,
				priority:  prio,
			}
		}

		// Record WorkDir & parent dir (e.g. /opt/app/current -> /opt/app)
		if pu.WorkDir != "" && filepath.IsAbs(pu.WorkDir) {
			wd := filepath.Clean(pu.WorkDir)
			dirMappings = append(dirMappings, dirMapping{dir: wd, group: grp})
			if canon, err := filepath.EvalSymlinks(wd); err == nil && canon != wd {
				dirMappings = append(dirMappings, dirMapping{dir: filepath.Clean(canon), group: grp})
			}
			serviceScanDirs = appendUnique(serviceScanDirs, wd)

			base := strings.ToLower(filepath.Base(wd))
			if base == "current" || base == "server" || base == "app" || base == "backend" || base == "api" || base == "web" {
				parent := filepath.Dir(wd)
				if parent != "/" && parent != "/opt" && parent != "/srv" && parent != "/home" && !isHomeRoot(parent) {
					dirMappings = append(dirMappings, dirMapping{dir: parent, group: grp})
					serviceScanDirs = appendUnique(serviceScanDirs, parent)
				}
			}
		}

		// Also inspect ExecStart paths inside /opt, /srv, /home, /var/www
		for _, ex := range pu.ExecStarts {
			for _, tok := range splitShellTokens(ex) {
				tok = strings.TrimLeft(tok, "-+@!:")
				if !strings.HasPrefix(tok, "/") {
					continue
				}
				if strings.HasPrefix(tok, "/opt/") || strings.HasPrefix(tok, "/srv/") || strings.HasPrefix(tok, "/home/") || strings.HasPrefix(tok, "/var/www/") {
					d := filepath.Dir(filepath.Clean(tok))
					if d != "/opt" && d != "/srv" && d != "/home" && d != "/var/www" && !isHomeRoot(d) {
						dirMappings = append(dirMappings, dirMapping{dir: d, group: grp})
						serviceScanDirs = appendUnique(serviceScanDirs, d)
					}
				}
			}
		}
	}

	// Sort dirMappings longest-first so nested service dirs match before parent dirs
	sort.Slice(dirMappings, func(i, j int) bool {
		return len(dirMappings[i].dir) > len(dirMappings[j].dir)
	})

	// Collect all scan roots
	var roots []string
	roots = append(roots, serviceScanDirs...)
	if dc.SelfDir != "" {
		roots = appendUnique(roots, filepath.Clean(dc.SelfDir))
	}
	for _, r := range dc.ExtraRoots {
		roots = appendUnique(roots, r)
	}
	for _, r := range dc.ScanRoots {
		roots = appendUnique(roots, r)
	}

	seenCanon := make(map[string]bool)
	visitedDirs := make(map[string]bool)
	var candidates []docCandidate

	for _, root := range roots {
		if ctx.Err() != nil {
			break
		}
		info, err := os.Stat(root)
		if err != nil || !info.IsDir() {
			continue
		}
		depthLimit := maxScanDepth
		if isHomeRoot(root) {
			depthLimit = 3
		}
		scanDocsDir(ctx, root, root, 0, depthLimit, visitedDirs, seenCanon, &candidates)
		if len(candidates) >= maxTotalDocs {
			break
		}
	}

	// Parse metadata and deduplicate identical content within same group+filename
	type dedupKey struct {
		group    string
		filename string
		hash     string
	}
	byDedup := make(map[dedupKey]indexedDoc)
	var orderedKeys []dedupKey

	for _, c := range candidates {
		if ctx.Err() != nil {
			break
		}
		data, err := os.ReadFile(c.canonPath)
		if err != nil {
			continue
		}
		if int64(len(data)) > maxDocFileBytes {
			continue
		}
		content := string(data)
		sum := sha256.Sum256(data)
		contentHash := hex.EncodeToString(sum[:8])

		// Determine group
		grp := ""
		for _, dm := range dirMappings {
			if isPathWithin(c.displayPath, dm.dir) || isPathWithin(c.canonPath, dm.dir) {
				grp = dm.group
				break
			}
		}
		if grp == "" {
			grp = inferDocGroupFromPath(c.displayPath, groupInfo)
		}
		if grp == "" {
			grp = "vps"
		}

		// Ensure group metadata exists
		gi, exists := groupInfo[grp]
		if !exists {
			gi = &svcGroupInfo{
				group:     grp,
				label:     prettyGroupLabel(grp),
				isService: false,
			}
			groupInfo[grp] = gi
		}

		filename := filepath.Base(c.displayPath)
		title, excerpt, words := parseMarkdownSummary(content, filename)
		id := makeDocID(c.canonPath)

		relPath := computeDocRelPath(c.displayPath, grp)

		meta := DocMeta{
			ID:         id,
			Title:      title,
			Filename:   filename,
			Path:       c.displayPath,
			RelPath:    relPath,
			Group:      grp,
			GroupLabel: gi.label,
			Unit:       gi.unit,
			Status:     gi.status,
			SizeBytes:  c.size,
			ModTime:    c.modTime,
			Excerpt:    excerpt,
			WordCount:  words,
		}

		dk := dedupKey{
			group:    grp,
			filename: strings.ToLower(filename),
			hash:     contentHash,
		}
		entry := indexedDoc{
			meta:      meta,
			canonPath: c.canonPath,
		}
		if prev, dup := byDedup[dk]; dup {
			if preferDocPath(entry.meta.Path, prev.meta.Path) {
				byDedup[dk] = entry
			}
		} else {
			byDedup[dk] = entry
			orderedKeys = append(orderedKeys, dk)
		}
	}

	newIndex := make(map[string]indexedDoc, len(orderedKeys))
	grouped := make(map[string][]DocMeta)
	for _, k := range orderedKeys {
		entry := byDedup[k]
		newIndex[entry.meta.ID] = entry
		grouped[entry.meta.Group] = append(grouped[entry.meta.Group], entry.meta)
	}

	dc.mu.Lock()
	dc.index = newIndex
	dc.mu.Unlock()

	groups := make([]DocGroup, 0, len(grouped))
	totalDocs := 0
	for grpID, docs := range grouped {
		sortDocList(docs)
		gi := groupInfo[grpID]
		groups = append(groups, DocGroup{
			ID:        grpID,
			Label:     gi.label,
			Unit:      gi.unit,
			Status:    gi.status,
			IsService: gi.isService,
			DocCount:  len(docs),
			Docs:      docs,
		})
		totalDocs += len(docs)
	}

	sortDocGroups(groups)

	return DocsIndexResponse{
		Hostname:    hostname,
		Demo:        false,
		TotalDocs:   totalDocs,
		TotalGroups: len(groups),
		GeneratedAt: time.Now().Unix(),
		Groups:      groups,
	}
}

func (dc *DocsCollector) GetDoc(ctx context.Context, id string, services []ServiceInfo, demo bool) (*DocContentResponse, error) {
	if !validDocIDRe.MatchString(id) {
		return nil, errors.New("identificator document invalid")
	}

	dc.mu.RLock()
	entry, ok := dc.index[id]
	dc.mu.RUnlock()

	if !ok {
		// Refresh index once (e.g., after server restart or deep-link visit before index fetch)
		dc.BuildIndex(ctx, services, demo)
		dc.mu.RLock()
		entry, ok = dc.index[id]
		dc.mu.RUnlock()
		if !ok {
			return nil, os.ErrNotExist
		}
	}

	if entry.isDemo {
		return &DocContentResponse{
			Doc:     entry.meta,
			Content: entry.demoBody,
		}, nil
	}

	info, err := os.Stat(entry.canonPath)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || !isMarkdownFile(entry.canonPath) {
		return nil, errors.New("fișier nepermis")
	}
	if info.Size() > maxDocFileBytes {
		return nil, errors.New("fișierul depășește limita de 1 MB")
	}

	data, err := os.ReadFile(entry.canonPath)
	if err != nil {
		return nil, err
	}
	content := string(data)
	meta := entry.meta
	meta.SizeBytes = info.Size()
	meta.ModTime = info.ModTime().Unix()
	title, excerpt, words := parseMarkdownSummary(content, meta.Filename)
	meta.Title = title
	meta.Excerpt = excerpt
	meta.WordCount = words

	return &DocContentResponse{
		Doc:     meta,
		Content: content,
	}, nil
}

/* ---------------- Directory Scanner ---------------- */

var ignoredDirNames = map[string]bool{
	"node_modules":  true,
	"venv":          true,
	".venv":         true,
	"env":           true,
	"__pycache__":   true,
	"site-packages": true,
	"dist-packages": true,
	"vendor":        true,
	"target":        true,
	"build":         true,
	"dist":          true,
	"snap":          true,
	"backups":       true,
	"releases":      true,
	"tmp":           true,
	"logs":          true,
	"data":          true,
	"go":            true,
	"cache":         true,
	"lost+found":    true,
}

func scanDocsDir(
	ctx context.Context,
	root string,
	dir string,
	depth int,
	maxDepth int,
	visitedDirs map[string]bool,
	seenCanon map[string]bool,
	out *[]docCandidate,
) {
	if ctx.Err() != nil || depth > maxDepth || len(*out) >= maxTotalDocs {
		return
	}

	canonDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		canonDir = filepath.Clean(dir)
	}
	if visitedDirs[canonDir] {
		return
	}
	visitedDirs[canonDir] = true

	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}

	// Sort entries deterministically
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Name() < entries[j].Name()
	})

	for _, e := range entries {
		if ctx.Err() != nil || len(*out) >= maxTotalDocs {
			return
		}
		name := e.Name()
		if name == "" || strings.HasPrefix(name, ".") || hasControlChars(name) {
			continue
		}

		fullPath := filepath.Join(dir, name)
		isSymlink := e.Type()&os.ModeSymlink != 0

		if isSymlink {
			// Only follow symlinks named "current" or pointing to a .md file
			info, err := os.Stat(fullPath)
			if err != nil {
				continue
			}
			if info.IsDir() {
				if name == "current" && depth < maxDepth {
					scanDocsDir(ctx, root, fullPath, depth+1, maxDepth, visitedDirs, seenCanon, out)
				}
				continue
			}
			if info.Mode().IsRegular() && isMarkdownFile(name) && info.Size() <= maxDocFileBytes {
				canonFile, err := filepath.EvalSymlinks(fullPath)
				if err != nil {
					continue
				}
				if !seenCanon[canonFile] {
					seenCanon[canonFile] = true
					*out = append(*out, docCandidate{
						displayPath: fullPath,
						canonPath:   canonFile,
						root:        root,
						size:        info.Size(),
						modTime:     info.ModTime().Unix(),
					})
				}
			}
			continue
		}

		if e.IsDir() {
			if ignoredDirNames[strings.ToLower(name)] {
				continue
			}
			if depth < maxDepth {
				scanDocsDir(ctx, root, fullPath, depth+1, maxDepth, visitedDirs, seenCanon, out)
			}
			continue
		}

		if !isMarkdownFile(name) {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() || info.Size() > maxDocFileBytes {
			continue
		}
		canonFile, err := filepath.EvalSymlinks(fullPath)
		if err != nil {
			canonFile = filepath.Clean(fullPath)
		}
		if seenCanon[canonFile] {
			continue
		}
		seenCanon[canonFile] = true
		*out = append(*out, docCandidate{
			displayPath: fullPath,
			canonPath:   canonFile,
			root:        root,
			size:        info.Size(),
			modTime:     info.ModTime().Unix(),
		})
	}
}

/* ---------------- Markdown Summary & Classification Helpers ---------------- */

func parseMarkdownSummary(content, filename string) (title, excerpt string, wordCount int) {
	wordCount = len(strings.Fields(content))
	lines := strings.Split(content, "\n")

	i := 0
	// Skip optional YAML frontmatter
	if len(lines) > 0 && strings.TrimSpace(lines[0]) == "---" {
		for j := 1; j < len(lines); j++ {
			if strings.TrimSpace(lines[j]) == "---" || strings.TrimSpace(lines[j]) == "..." {
				i = j + 1
				break
			}
		}
	}

	inFence := false
	var paraLines []string

	for ; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if trimmed == "" {
			if len(paraLines) > 0 && excerpt == "" {
				excerpt = cleanInlineMarkdown(strings.Join(paraLines, " "))
				paraLines = nil
			}
			continue
		}

		// ATX heading
		if strings.HasPrefix(trimmed, "#") {
			level := 0
			for level < len(trimmed) && trimmed[level] == '#' {
				level++
			}
			if level >= 1 && level <= 6 && (level == len(trimmed) || trimmed[level] == ' ' || trimmed[level] == '\t') {
				headingText := strings.TrimSpace(trimmed[level:])
				headingText = strings.TrimRight(headingText, "# ")
				if title == "" && headingText != "" {
					title = cleanInlineMarkdown(headingText)
				}
				continue
			}
		}

		// Skip horizontal rules, tables, blockquotes, lists for excerpt
		if isHRLine(trimmed) || strings.HasPrefix(trimmed, "|") || strings.HasPrefix(trimmed, ">") {
			continue
		}
		if strings.HasPrefix(trimmed, "- ") || strings.HasPrefix(trimmed, "* ") || strings.HasPrefix(trimmed, "+ ") {
			continue
		}
		if excerpt == "" && len(paraLines) < 3 {
			paraLines = append(paraLines, trimmed)
		}
	}

	if excerpt == "" && len(paraLines) > 0 {
		excerpt = cleanInlineMarkdown(strings.Join(paraLines, " "))
	}

	if title == "" {
		base := filename
		ext := filepath.Ext(base)
		title = strings.TrimSuffix(base, ext)
	}
	if len([]rune(excerpt)) > 165 {
		runes := []rune(excerpt)
		excerpt = strings.TrimSpace(string(runes[:162])) + "…"
	}
	return title, excerpt, wordCount
}

var (
	reMDLink  = regexp.MustCompile(`\[([^\]]+)\]\([^)]+\)`)
	reMDStyle = regexp.MustCompile(`(\*\*|__|~~|\*|` + "`" + `)`)
)

func cleanInlineMarkdown(s string) string {
	s = reMDLink.ReplaceAllString(s, "$1")
	s = reMDStyle.ReplaceAllString(s, "")
	s = strings.Join(strings.Fields(s), " ")
	return strings.TrimSpace(s)
}

func isHRLine(s string) bool {
	if len(s) < 3 {
		return false
	}
	ch := s[0]
	if ch != '-' && ch != '*' && ch != '_' {
		return false
	}
	count := 0
	for i := 0; i < len(s); i++ {
		if s[i] == ch {
			count++
		} else if s[i] != ' ' {
			return false
		}
	}
	return count >= 3
}

func inferDocGroupFromPath[T any](p string, knownGroups map[string]*T) string {
	parts := strings.Split(filepath.Clean(p), "/")
	var seg string
	for i := 0; i < len(parts); i++ {
		switch parts[i] {
		case "opt", "srv":
			if i+1 < len(parts) {
				seg = parts[i+1]
			}
		case "www":
			if i > 0 && parts[i-1] == "var" && i+1 < len(parts) {
				seg = parts[i+1]
			}
		case "home":
			if i+2 < len(parts) {
				cand := parts[i+2]
				if cand == "apps" && i+3 < len(parts) {
					seg = parts[i+3]
				} else if !isMarkdownFile(cand) {
					seg = cand
				}
			}
		}
		if seg != "" {
			break
		}
	}
	if seg == "" {
		// Fallback to parent directory name
		parent := filepath.Base(filepath.Dir(p))
		if parent != "" && parent != "." && parent != "/" {
			seg = parent
		}
	}
	if seg == "" {
		return "vps"
	}

	low := strings.ToLower(seg)
	if _, ok := knownGroups[low]; ok {
		return low
	}

	// Normalize common folder suffixes like -deploy, -api, -app, -server
	norm := low
	for _, suf := range []string{"-deploy", "-deployment", "-ops-deploy", "-api", "-web", "-app", "-server", "-service"} {
		if strings.HasSuffix(norm, suf) && len(norm) > len(suf) {
			trimmed := strings.TrimSuffix(norm, suf)
			if _, ok := knownGroups[trimmed]; ok {
				return trimmed
			}
			norm = trimmed
			break
		}
	}
	return norm
}

func computeDocRelPath(fullPath, group string) string {
	clean := filepath.Clean(fullPath)
	parts := strings.Split(clean, "/")
	for i, part := range parts {
		low := strings.ToLower(part)
		if low == group || low == group+"-deploy" || low == group+"-api" || low == "service-"+group {
			if i+1 < len(parts) {
				return strings.Join(parts[i+1:], "/")
			}
		}
	}
	return filepath.Base(clean)
}

func prettyGroupLabel(grp string) string {
	switch grp {
	case "vps":
		return "VPS General"
	case "vps-ops":
		return "VPS Ops & Backup"
	case "monitor":
		return "Service Monitor"
	default:
		return grp
	}
}

func serviceRepPriority(svc ServiceInfo, pu *parsedUnit) int {
	p := 10
	if isBackupService(svc.Name, pu) {
		p += 40
	}
	if strings.HasSuffix(svc.ShortName, "-listener") || strings.HasSuffix(svc.ShortName, "-worker") {
		p += 15
	}
	switch svc.ActiveState {
	case "active":
		p += 0
	case "failed":
		p += 5
	default:
		p += 10
	}
	return p
}

func preferDocPath(candidate, existing string) bool {
	// Prefer /opt/... over /home/... when identical copy exists, else shorter path
	cOpt := strings.HasPrefix(candidate, "/opt/")
	eOpt := strings.HasPrefix(existing, "/opt/")
	if cOpt != eOpt {
		return cOpt
	}
	if len(candidate) != len(existing) {
		return len(candidate) < len(existing)
	}
	return candidate < existing
}

func sortDocList(docs []DocMeta) {
	sort.Slice(docs, func(i, j int) bool {
		a, b := docs[i], docs[j]
		aReadme := strings.EqualFold(a.Filename, "README.md")
		bReadme := strings.EqualFold(b.Filename, "README.md")
		if aReadme != bReadme {
			return aReadme
		}
		if strings.ToLower(a.Filename) != strings.ToLower(b.Filename) {
			return strings.ToLower(a.Filename) < strings.ToLower(b.Filename)
		}
		return a.Path < b.Path
	})
}

func sortDocGroups(groups []DocGroup) {
	sort.Slice(groups, func(i, j int) bool {
		a, b := groups[i], groups[j]
		if a.IsService != b.IsService {
			return a.IsService
		}
		return strings.ToLower(a.Label) < strings.ToLower(b.Label)
	})
}

func isMarkdownFile(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	return ext == ".md" || ext == ".markdown"
}

func isPathWithin(path, dir string) bool {
	cleanPath := filepath.Clean(path)
	cleanDir := filepath.Clean(dir)
	if cleanPath == cleanDir {
		return true
	}
	if !strings.HasSuffix(cleanDir, string(os.PathSeparator)) {
		cleanDir += string(os.PathSeparator)
	}
	return strings.HasPrefix(cleanPath, cleanDir)
}

func isHomeRoot(dir string) bool {
	clean := filepath.Clean(dir)
	if !strings.HasPrefix(clean, "/home/") {
		return false
	}
	rest := strings.TrimPrefix(clean, "/home/")
	return rest != "" && !strings.Contains(rest, "/")
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func makeDocID(canonPath string) string {
	sum := sha256.Sum256([]byte(canonPath))
	return hex.EncodeToString(sum[:8])
}

/* ---------------- Demo Mode Documents ---------------- */

func (dc *DocsCollector) buildDemoIndex(services []ServiceInfo) DocsIndexResponse {
	now := time.Now().Unix()
	statusOf := func(unit string) string {
		for _, s := range services {
			if s.Name == unit {
				return normalizeServiceStatus(s.ActiveState)
			}
		}
		return "active"
	}

	type demoSpec struct {
		group      string
		groupLabel string
		unit       string
		status     string
		isService  bool
		path       string
		filename   string
		modOffset  int64
		body       string
	}

	specs := []demoSpec{
		{
			group:      "monitor",
			groupLabel: "Service Monitor",
			unit:       "service-monitor.service",
			status:     statusOf("service-monitor.service"),
			isService:  true,
			path:       "/home/ubuntu/monitor/README.md",
			filename:   "README.md",
			modOffset:  3600,
			body: `# Service Monitor (Minimalist Systemd Dashboard)

Interfață web ultra-lightweight (~8 MB RAM) pentru monitorizarea și controlul serviciilor ` + "`systemd`" + ` de pe VPS, accesibilă exclusiv prin tunel SSH.

## Instalare rapidă

` + "```bash" + `
cd /home/ubuntu/monitor
sudo ./install-service.sh
` + "```" + `

Serviciul ascultă doar pe ` + "`127.0.0.1:8787`" + ` cu ` + "`MemoryMax=64M`" + `.

## Conectare prin tunel SSH

` + "```powershell" + `
ssh -i "$env:USERPROFILE\.ssh\oracle.key" -N -L 127.0.0.1:8787:127.0.0.1:8787 ubuntu@141.147.0.189
` + "```" + `

> [!TIP]
> Poți folosi alias-ul ` + "`ssh -N monitor`" + ` după ce îl configurezi în ` + "`~/.ssh/config`" + `.
`,
		},
		{
			group:      "saniuta",
			groupLabel: "saniuta",
			unit:       "saniuta.service",
			status:     statusOf("saniuta.service"),
			isService:  true,
			path:       "/home/ubuntu/saniuta-deploy/README.md",
			filename:   "README.md",
			modOffset:  86400 * 2,
			body: `# Deploy Săniuța la Vale

Serviciu Colyseus / Node.js servit prin Caddy pe **https://saniuta-la-vale.duckdns.org**.

| Componentă | Locație |
|---|---|
| Release curent | ` + "`/opt/saniuta/current`" + ` |
| Client static | ` + "`/var/www/saniuta`" + ` |
| Port intern | ` + "`127.0.0.1:2570`" + ` |
| Bază date | ` + "`/var/lib/saniuta/leaderboard.db`" + ` |

## Comenzi utile

` + "```bash" + `
systemctl status saniuta --no-pager
journalctl -u saniuta -n 50 --no-pager
curl -s http://127.0.0.1:2570/health
` + "```" + `

Vezi și [SECURITY.md](SECURITY.md) pentru checklist-ul de securitate.
`,
		},
		{
			group:      "saniuta",
			groupLabel: "saniuta",
			unit:       "saniuta.service",
			status:     statusOf("saniuta.service"),
			isService:  true,
			path:       "/home/ubuntu/saniuta-deploy/SECURITY.md",
			filename:   "SECURITY.md",
			modOffset:  86400 * 3,
			body: `# Securitate: Checklist Săniuța

Verificări înainte de publicare:

## Rețea și izolare
- [x] Serverul ascultă exclusiv pe ` + "`127.0.0.1:2570`" + `
- [x] ` + "`ProtectSystem=strict`" + ` și ` + "`MemoryMax=150M`" + ` în unit-ul systemd
- [x] Rate limit per IP activ prin ` + "`X-Forwarded-For`" + `
- [ ] Audit periodic ` + "`systemd-analyze security saniuta`" + `
`,
		},
		{
			group:      "car-boss",
			groupLabel: "car-boss",
			unit:       "car-boss.service",
			status:     statusOf("car-boss.service"),
			isService:  true,
			path:       "/opt/car-boss/current/README.md",
			filename:   "README.md",
			modOffset:  86400,
			body: `# Car Boss — Documentație Serviciu

Aplicație web & API servită prin Caddy la portul intern ` + "`127.0.0.1:2571`" + `.

## Healthcheck

` + "```bash" + `
curl -fsS http://127.0.0.1:2571/health
` + "```" + `

## Rollback

Comutare atomică a symlink-ului ` + "`/opt/car-boss/current`" + ` către release-ul anterior și restart serviciu.
`,
		},
		{
			group:      "vps-ops",
			groupLabel: "VPS Ops & Backup",
			unit:       "",
			status:     "",
			isService:  false,
			path:       "/opt/vps-ops/README.md",
			filename:   "README.md",
			modOffset:  86400 * 5,
			body: `# VPS Backup & Restore Ops Suite

Suită completă pentru backup (` + "`vps-backup`" + `) și restaurare (` + "`vps-restore`" + `) a tuturor serviciilor custom, bazelor SQLite/PostgreSQL și configurației Caddy.

## Creare backup

` + "```bash" + `
sudo vps-backup
` + "```" + `

> **Security Note:** Arhivele conțin fișiere ` + "`.env`" + ` și credențiale. Păstrează-le într-o locație privată.
`,
		},
	}

	newIndex := make(map[string]indexedDoc, len(specs))
	groupMap := make(map[string]*DocGroup)

	for _, sp := range specs {
		id := makeDocID("demo:" + sp.path)
		title, excerpt, words := parseMarkdownSummary(sp.body, sp.filename)
		meta := DocMeta{
			ID:         id,
			Title:      title,
			Filename:   sp.filename,
			Path:       sp.path,
			RelPath:    sp.filename,
			Group:      sp.group,
			GroupLabel: sp.groupLabel,
			Unit:       sp.unit,
			Status:     sp.status,
			SizeBytes:  int64(len(sp.body)),
			ModTime:    now - sp.modOffset,
			Excerpt:    excerpt,
			WordCount:  words,
		}
		newIndex[id] = indexedDoc{
			meta:      meta,
			canonPath: sp.path,
			demoBody:  sp.body,
			isDemo:    true,
		}
		g, ok := groupMap[sp.group]
		if !ok {
			g = &DocGroup{
				ID:        sp.group,
				Label:     sp.groupLabel,
				Unit:      sp.unit,
				Status:    sp.status,
				IsService: sp.isService,
			}
			groupMap[sp.group] = g
		}
		g.Docs = append(g.Docs, meta)
		g.DocCount = len(g.Docs)
	}

	dc.mu.Lock()
	dc.index = newIndex
	dc.mu.Unlock()

	groups := make([]DocGroup, 0, len(groupMap))
	for _, g := range groupMap {
		sortDocList(g.Docs)
		groups = append(groups, *g)
	}
	sortDocGroups(groups)

	return DocsIndexResponse{
		Hostname:    "demo-vps",
		Demo:        true,
		TotalDocs:   len(specs),
		TotalGroups: len(groups),
		GeneratedAt: now,
		Groups:      groups,
	}
}

func splitExtraDirs(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []string
	sc := bufio.NewScanner(strings.NewReader(raw))
	sc.Split(func(data []byte, atEOF bool) (advance int, token []byte, err error) {
		for i, b := range data {
			if b == ',' || b == ':' || b == '\n' {
				return i + 1, data[:i], nil
			}
		}
		if atEOF && len(data) > 0 {
			return len(data), data, nil
		}
		return 0, nil, nil
	})
	for sc.Scan() {
		if s := strings.TrimSpace(sc.Text()); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// Format error string helper for missing doc responses
func formatDocErr(err error) string {
	if errors.Is(err, os.ErrNotExist) {
		return "documentul nu a fost găsit"
	}
	return fmt.Sprintf("nu s-a putut citi documentul: %v", err)
}
