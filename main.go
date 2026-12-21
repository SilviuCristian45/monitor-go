package main

import (
	"bufio"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

//go:embed web/*
var embeddedWeb embed.FS

type App struct {
	auth     *AuthManager
	prefs    *PrefsStore
	metrics  *MetricsCollector
	systemd  SystemdProvider
	topology *TopologyCollector
	docs     *DocsCollector
	demoMode bool
	webFS    fs.FS
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "setup" {
		if err := runSetup(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "Eroare setup: %v\n", err)
			os.Exit(1)
		}
		return
	}

	defaultDir := defaultDataDir()
	listenAddr := flag.String("listen", envOr("LISTEN_ADDR", "127.0.0.1:8787"), "Adresa de ascultare (ex: 127.0.0.1:8787 sau 0.0.0.0:8787)")
	dataDir := flag.String("data-dir", envOr("DATA_DIR", defaultDir), "Directorul pentru date (auth.json, prefs.json)")
	webDir := flag.String("web-dir", envOr("WEB_DIR", ""), "Director opțional pentru fișierele web (suprascrie UI-ul integrat)")
	selfUnit := flag.String("self-unit", envOr("MONITOR_SELF_UNIT", "service-monitor.service"), "Numele unității systemd proprii")
	useSudo := flag.String("sudo", envOr("USE_SUDO", "auto"), "Folosire sudo pentru acțiuni systemctl: auto, always, never")
	secureCookie := flag.Bool("secure-cookie", envBool("COOKIE_SECURE", false), "Forțează flag-ul Secure pe cookie")
	trustProxy := flag.Bool("trust-proxy", envBool("TRUST_PROXY", true), "Acceptă X-Forwarded-For / X-Forwarded-Proto de la reverse proxy local")
	docsDirs := flag.String("docs-dirs", envOr("DOCS_DIRS", ""), "Directoare suplimentare pentru documentații .md (separate prin virgulă)")
	demoMode := flag.Bool("demo", envBool("MONITOR_DEMO", false), "Mod demo cu servicii simulate (doar pentru testare)")
	flag.Parse()

	auth, err := NewAuthManager(*dataDir, *secureCookie, *trustProxy)
	if err != nil {
		log.Fatalf("Eroare inițializare autentificare: %v", err)
	}

	if !auth.IsConfigured() {
		envUser := strings.TrimSpace(os.Getenv("MONITOR_USER"))
		envPass := os.Getenv("MONITOR_PASS")
		if envUser != "" && envPass != "" {
			if err := auth.SetCredentials(envUser, envPass); err != nil {
				log.Fatalf("Eroare configurare cont din variabile de mediu: %v", err)
			}
			log.Printf("Contul '%s' a fost configurat din variabilele de mediu.", envUser)
		} else {
			fmt.Fprintf(os.Stderr, "\n[!] Nu există încă niciun cont configurat în %s/auth.json.\n", *dataDir)
			fmt.Fprintf(os.Stderr, "    Configurează contul tău privat rulând:\n\n")
			fmt.Fprintf(os.Stderr, "      ./monitor setup\n\n")
			os.Exit(1)
		}
	}

	prefs, err := NewPrefsStore(*dataDir)
	if err != nil {
		log.Fatalf("Eroare încărcare preferințe: %v", err)
	}

	var provider SystemdProvider
	if *demoMode {
		log.Printf("ATENȚIE: Pornit în modul DEMO (servicii simulate).")
		provider = NewDemoSystemdProvider()
	} else {
		provider = NewRealSystemdProvider(*selfUnit, *useSudo)
	}

	var webFS fs.FS
	if *webDir != "" {
		webFS = os.DirFS(*webDir)
		log.Printf("Fișiere web încărcate din directorul: %s", *webDir)
	} else {
		sub, err := fs.Sub(embeddedWeb, "web")
		if err != nil {
			log.Fatalf("Eroare FS integrat: %v", err)
		}
		webFS = sub
	}

	app := &App{
		auth:     auth,
		prefs:    prefs,
		metrics:  NewMetricsCollector(),
		systemd:  provider,
		topology: NewTopologyCollector(*listenAddr, *selfUnit),
		docs:     NewDocsCollector(splitExtraDirs(*docsDirs)),
		demoMode: *demoMode,
		webFS:    webFS,
	}

	srv := &http.Server{
		Addr:              *listenAddr,
		Handler:           app.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      35 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    1 << 15,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		log.Printf("Service Monitor pornit pe http://%s (utilizator: %s)", *listenAddr, auth.Username())
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("Eroare server HTTP: %v", err)
		}
	}()

	<-ctx.Done()
	log.Printf("Oprire server...")
	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutCtx)
}

func (a *App) Handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/auth/me", a.handleAuthMe)
	mux.HandleFunc("POST /api/auth/login", a.requireCSRF(a.handleLogin))
	mux.HandleFunc("POST /api/auth/logout", a.requireCSRF(a.handleLogout))
	mux.HandleFunc("POST /api/auth/password", a.requireAuth(a.requireCSRF(a.handleChangePassword)))

	mux.HandleFunc("GET /api/overview", a.requireAuth(a.handleOverview))
	mux.HandleFunc("GET /api/topology", a.requireAuth(a.handleTopology))
	mux.HandleFunc("GET /api/docs", a.requireAuth(a.handleDocsIndex))
	mux.HandleFunc("GET /api/docs/{id}", a.requireAuth(a.handleDocContent))
	mux.HandleFunc("POST /api/services/{unit}/action", a.requireAuth(a.requireCSRF(a.handleServiceAction)))
	mux.HandleFunc("GET /api/services/{unit}/logs", a.requireAuth(a.handleServiceLogs))
	mux.HandleFunc("POST /api/services/{unit}/pin", a.requireAuth(a.requireCSRF(a.handleServicePin)))
	mux.HandleFunc("POST /api/services/{unit}/label", a.requireAuth(a.requireCSRF(a.handleServiceLabel)))

	mux.HandleFunc("GET /map", a.handleMapPage)
	mux.HandleFunc("GET /world", a.handleWorldPage)
	mux.HandleFunc("GET /docs", a.handleDocsPage)

	fileServer := http.FileServer(http.FS(a.webFS))
	mux.Handle("/", fileServer)

	return securityHeadersMiddleware(mux)
}

func securityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			h.Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

func (a *App) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if _, ok := a.auth.ValidateRequest(r); !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "autentificare necesară"})
			return
		}
		next(w, r)
	}
}

func (a *App) requireCSRF(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Requested-With") != "fetch" {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "cerere invalidă (lipsește antetul de securitate)"})
			return
		}
		next(w, r)
	}
}

func (a *App) handleAuthMe(w http.ResponseWriter, r *http.Request) {
	user, ok := a.auth.ValidateRequest(r)
	if !ok {
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated": false,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"username":      user,
		"demo":          a.demoMode,
	})
}

func (a *App) handleLogin(w http.ResponseWriter, r *http.Request) {
	ip := a.auth.ClientIP(r)
	if allowed, retrySec := a.auth.CheckRateLimit(ip); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(retrySec))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"error": fmt.Sprintf("Prea multe încercări eșuate. Încearcă din nou în %d secunde.", retrySec),
		})
		return
	}

	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "date invalide"})
		return
	}

	req.Username = strings.TrimSpace(req.Username)
	if !a.auth.Verify(req.Username, req.Password) {
		a.auth.RecordLoginFailure(ip)
		log.Printf("Autentificare eșuată de la IP %s", ip)
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Utilizator sau parolă incorectă."})
		return
	}

	a.auth.ResetRateLimit(ip)
	token, exp, err := a.auth.CreateSession(req.Username)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "nu s-a putut crea sesiunea"})
		return
	}
	a.auth.SetSessionCookie(w, r, token, exp)
	log.Printf("Autentificare reușită pentru '%s' de la IP %s", req.Username, ip)
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"username":      req.Username,
		"demo":          a.demoMode,
	})
}

func (a *App) handleLogout(w http.ResponseWriter, r *http.Request) {
	a.auth.DeleteSessionFromRequest(r)
	a.auth.ClearSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	user, _ := a.auth.ValidateRequest(r)

	var req struct {
		CurrentPassword string `json:"current_password"`
		NewPassword     string `json:"new_password"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "date invalide"})
		return
	}

	if !a.auth.Verify(user, req.CurrentPassword) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Parola curentă este incorectă."})
		return
	}
	if err := a.auth.SetCredentials(user, req.NewPassword); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	token, exp, err := a.auth.CreateSession(user)
	if err == nil {
		a.auth.SetSessionCookie(w, r, token, exp)
	}
	log.Printf("Parola pentru '%s' a fost actualizată.", user)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleOverview(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	metrics := a.metrics.Collect()
	services, err := a.systemd.ListServices(ctx)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"error":   err.Error(),
			"metrics": metrics,
		})
		return
	}

	prefs := a.prefs.Get()
	pinnedSet := make(map[string]bool, len(prefs.Pinned))
	for _, p := range prefs.Pinned {
		pinnedSet[p] = true
	}

	var activeCount, failedCount, inactiveCount, mineCount int
	for i := range services {
		services[i].Pinned = pinnedSet[services[i].Name]
		if lbl, ok := prefs.Labels[services[i].Name]; ok {
			services[i].Label = lbl
		}
		if services[i].Pinned || services[i].IsCustom {
			mineCount++
		}
		switch services[i].ActiveState {
		case "active":
			activeCount++
		case "failed":
			failedCount++
		default:
			inactiveCount++
		}
	}
	sortServices(services)

	writeJSON(w, http.StatusOK, map[string]any{
		"metrics":  metrics,
		"services": services,
		"counts": map[string]int{
			"total":    len(services),
			"active":   activeCount,
			"failed":   failedCount,
			"inactive": inactiveCount,
			"mine":     mineCount,
		},
		"demo": a.demoMode,
	})
}

func (a *App) handleMapPage(w http.ResponseWriter, r *http.Request) {
	data, err := fs.ReadFile(a.webFS, "map.html")
	if err != nil {
		http.Error(w, "pagina hărții nu a fost găsită", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(data)
}

func (a *App) handleWorldPage(w http.ResponseWriter, r *http.Request) {
	data, err := fs.ReadFile(a.webFS, "world.html")
	if err != nil {
		http.Error(w, "pagina lumii 3D nu a fost găsită", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(data)
}

func (a *App) handleDocsPage(w http.ResponseWriter, r *http.Request) {
	data, err := fs.ReadFile(a.webFS, "docs.html")
	if err != nil {
		http.Error(w, "pagina de documentație nu a fost găsită", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(data)
}

func (a *App) listEnrichedServices(ctx context.Context) []ServiceInfo {
	services, err := a.systemd.ListServices(ctx)
	if err != nil {
		return nil
	}
	prefs := a.prefs.Get()
	pinnedSet := make(map[string]bool, len(prefs.Pinned))
	for _, p := range prefs.Pinned {
		pinnedSet[p] = true
	}
	for i := range services {
		services[i].Pinned = pinnedSet[services[i].Name]
		if lbl, ok := prefs.Labels[services[i].Name]; ok {
			services[i].Label = lbl
		}
	}
	return services
}

func (a *App) handleDocsIndex(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	dc := a.docs
	if dc == nil {
		dc = NewDocsCollector(nil)
		a.docs = dc
	}

	services := a.listEnrichedServices(ctx)
	resp := dc.BuildIndex(ctx, services, a.demoMode)
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handleDocContent(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	dc := a.docs
	if dc == nil {
		dc = NewDocsCollector(nil)
		a.docs = dc
	}

	services := a.listEnrichedServices(ctx)
	doc, err := dc.GetDoc(ctx, id, services, a.demoMode)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, os.ErrNotExist) {
			status = http.StatusNotFound
		} else if strings.Contains(err.Error(), "invalid") || strings.Contains(err.Error(), "nepermis") {
			status = http.StatusBadRequest
		}
		writeJSON(w, status, map[string]any{"error": formatDocErr(err)})
		return
	}

	writeJSON(w, http.StatusOK, doc)
}

func (a *App) handleTopology(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()

	services, err := a.systemd.ListServices(ctx)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"error": err.Error(),
		})
		return
	}

	prefs := a.prefs.Get()
	pinnedSet := make(map[string]bool, len(prefs.Pinned))
	for _, p := range prefs.Pinned {
		pinnedSet[p] = true
	}
	for i := range services {
		services[i].Pinned = pinnedSet[services[i].Name]
		if lbl, ok := prefs.Labels[services[i].Name]; ok {
			services[i].Label = lbl
		}
	}

	tc := a.topology
	if tc == nil {
		tc = NewTopologyCollector("127.0.0.1:8787", "service-monitor.service")
	}

	var graph TopologyGraph
	if a.demoMode {
		graph = tc.BuildDemo(services)
	} else {
		includeSystem := r.URL.Query().Get("system") == "1" || strings.EqualFold(r.URL.Query().Get("system"), "true")
		graph = tc.Build(ctx, services, includeSystem)
	}

	writeJSON(w, http.StatusOK, graph)
}

func (a *App) handleServiceAction(w http.ResponseWriter, r *http.Request) {
	unit := r.PathValue("unit")
	if err := ValidateUnitName(unit); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	var req struct {
		Action string `json:"action"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "date invalide"})
		return
	}
	if err := ValidateAction(req.Action); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	// Check if targeting self
	if realProv, ok := a.systemd.(*RealSystemdProvider); ok && unit == realProv.selfUnit {
		if req.Action == "stop" {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error": "Nu poți opri chiar interfața de monitorizare din UI. Poți folosi Restart sau oprirea din SSH.",
			})
			return
		}
		if req.Action == "restart" {
			go func() {
				time.Sleep(200 * time.Millisecond)
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				_ = a.systemd.Action(ctx, unit, "restart")
			}()
			writeJSON(w, http.StatusAccepted, map[string]any{
				"ok":      true,
				"message": "Repornirea monitorului a fost inițiată. Reconectare în câteva secunde...",
			})
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()

	user, _ := a.auth.ValidateRequest(r)
	log.Printf("Utilizatorul '%s' execută '%s' pe %s", user, req.Action, unit)

	if err := a.systemd.Action(ctx, unit, req.Action); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleServiceLogs(w http.ResponseWriter, r *http.Request) {
	unit := r.PathValue("unit")
	if err := ValidateUnitName(unit); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	lines := 100
	if raw := r.URL.Query().Get("lines"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			lines = n
		}
	}
	if lines < 10 {
		lines = 10
	}
	if lines > 500 {
		lines = 500
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	out, err := a.systemd.Logs(ctx, unit, lines)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"unit":  unit,
		"lines": lines,
		"logs":  out,
	})
}

func (a *App) handleServicePin(w http.ResponseWriter, r *http.Request) {
	unit := r.PathValue("unit")
	if err := ValidateUnitName(unit); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	var req struct {
		Pinned bool `json:"pinned"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "date invalide"})
		return
	}

	if err := a.prefs.SetPinned(unit, req.Pinned); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "nu s-au putut salva preferințele"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pinned": req.Pinned})
}

func (a *App) handleServiceLabel(w http.ResponseWriter, r *http.Request) {
	unit := r.PathValue("unit")
	if err := ValidateUnitName(unit); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	var req struct {
		Label string `json:"label"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "date invalide"})
		return
	}
	req.Label = strings.TrimSpace(req.Label)
	if len([]rune(req.Label)) > 48 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "eticheta poate avea maxim 48 de caractere"})
		return
	}

	if err := a.prefs.SetLabel(unit, req.Label); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "nu s-au putut salva preferințele"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "label": req.Label})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	// Ensure no trailing garbage
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return errors.New("trailing data")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func runSetup(args []string) error {
	fs := flag.NewFlagSet("setup", flag.ExitOnError)
	dataDir := fs.String("data-dir", envOr("DATA_DIR", defaultDataDir()), "Directorul pentru auth.json")
	if err := fs.Parse(args); err != nil {
		return err
	}

	auth, err := NewAuthManager(*dataDir, false, true)
	if err != nil {
		return err
	}

	username := strings.TrimSpace(os.Getenv("MONITOR_USER"))
	password := os.Getenv("MONITOR_PASS")

	if username == "" || password == "" {
		reader := bufio.NewReader(os.Stdin)
		fmt.Println("=== Configurare cont privat Service Monitor ===")
		if auth.IsConfigured() {
			fmt.Printf("Cont existent: %s (va fi suprascris)\n", auth.Username())
		}
		if username == "" {
			fmt.Print("Nume utilizator: ")
			line, err := reader.ReadString('\n')
			if err != nil && !errors.Is(err, io.EOF) {
				return err
			}
			username = strings.TrimSpace(line)
		}
		if password == "" {
			p1, err := readPassword("Parolă (min. 8 caractere): ")
			if err != nil {
				return err
			}
			p2, err := readPassword("Confirmă parola: ")
			if err != nil {
				return err
			}
			if p1 != p2 {
				return errors.New("parolele nu coincid")
			}
			password = p1
		}
	}

	if err := auth.SetCredentials(username, password); err != nil {
		return err
	}
	fmt.Printf("Contul '%s' a fost salvat securizat în %s/auth.json (permisiuni 0600).\n", username, *dataDir)
	return nil
}

func readPassword(prompt string) (string, error) {
	fmt.Print(prompt)
	fd := int(os.Stdin.Fd())
	var oldState syscall.Termios
	isTTY := ioctlTermios(fd, syscall.TCGETS, &oldState) == nil
	if isTTY {
		newState := oldState
		newState.Lflag &^= syscall.ECHO
		_ = ioctlTermios(fd, syscall.TCSETS, &newState)
		defer func() {
			_ = ioctlTermios(fd, syscall.TCSETS, &oldState)
			fmt.Println()
		}()
	}

	reader := bufio.NewReader(os.Stdin)
	line, err := reader.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	return strings.TrimRight(line, "\r\n"), nil
}

func ioctlTermios(fd int, req uintptr, t *syscall.Termios) error {
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), req, uintptr(unsafe.Pointer(t)))
	if errno != 0 {
		return errno
	}
	return nil
}

func defaultDataDir() string {
	exe, err := os.Executable()
	if err == nil {
		return filepath.Join(filepath.Dir(exe), "data")
	}
	return "./data"
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	v := strings.TrimSpace(strings.ToLower(os.Getenv(key)))
	switch v {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}
