package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	pbkdf2Iterations = 210000
	pbkdf2KeyLen     = 32
	saltLen          = 16
	sessionCookie    = "monitor_sid"
	sessionTTL       = 7 * 24 * time.Hour
	maxSessions      = 24
	rateLimitMax     = 5
	rateLimitWindow  = 15 * time.Minute
	maxRateLimitIPs  = 512
)

type AuthConfig struct {
	Username   string `json:"username"`
	SaltHex    string `json:"salt_hex"`
	HashHex    string `json:"hash_hex"`
	Iterations int    `json:"iterations"`
	UpdatedAt  string `json:"updated_at"`
}

type sessionEntry struct {
	username  string
	expiresAt time.Time
}

type rateEntry struct {
	failures    int
	windowStart time.Time
}

type AuthManager struct {
	configPath  string
	forceSecure bool
	trustProxy  bool

	mu       sync.RWMutex
	cfg      *AuthConfig
	sessions map[string]sessionEntry

	rateMu sync.Mutex
	rates  map[string]*rateEntry
}

func NewAuthManager(dataDir string, forceSecure, trustProxy bool) (*AuthManager, error) {
	am := &AuthManager{
		configPath:  filepath.Join(dataDir, "auth.json"),
		forceSecure: forceSecure,
		trustProxy:  trustProxy,
		sessions:    make(map[string]sessionEntry),
		rates:       make(map[string]*rateEntry),
	}

	if err := am.Load(); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	return am, nil
}

func (am *AuthManager) IsConfigured() bool {
	am.mu.RLock()
	defer am.mu.RUnlock()
	return am.cfg != nil && am.cfg.Username != "" && am.cfg.HashHex != ""
}

func (am *AuthManager) Username() string {
	am.mu.RLock()
	defer am.mu.RUnlock()
	if am.cfg == nil {
		return ""
	}
	return am.cfg.Username
}

func (am *AuthManager) Load() error {
	raw, err := os.ReadFile(am.configPath)
	if err != nil {
		return err
	}
	var cfg AuthConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("invalid auth config: %w", err)
	}
	if cfg.Username == "" || cfg.SaltHex == "" || cfg.HashHex == "" {
		return errors.New("incomplete auth config")
	}
	if cfg.Iterations <= 0 {
		cfg.Iterations = pbkdf2Iterations
	}
	am.mu.Lock()
	am.cfg = &cfg
	am.mu.Unlock()
	return nil
}

func (am *AuthManager) SetCredentials(username, password string) error {
	username = strings.TrimSpace(username)
	if len(username) < 2 || len(username) > 64 {
		return errors.New("numele de utilizator trebuie să aibă între 2 și 64 de caractere")
	}
	if len(password) < 8 {
		return errors.New("parola trebuie să aibă cel puțin 8 caractere")
	}

	salt := make([]byte, saltLen)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	dk, err := pbkdf2.Key(sha256.New, password, salt, pbkdf2Iterations, pbkdf2KeyLen)
	if err != nil {
		return err
	}

	cfg := &AuthConfig{
		Username:   username,
		SaltHex:    hex.EncodeToString(salt),
		HashHex:    hex.EncodeToString(dk),
		Iterations: pbkdf2Iterations,
		UpdatedAt:  time.Now().UTC().Format(time.RFC3339),
	}

	if err := writeJSONAtomic(am.configPath, cfg, 0600); err != nil {
		return err
	}

	am.mu.Lock()
	am.cfg = cfg
	// Invalidate all existing sessions on credential change
	am.sessions = make(map[string]sessionEntry)
	am.mu.Unlock()
	return nil
}

func (am *AuthManager) Verify(username, password string) bool {
	am.mu.RLock()
	cfg := am.cfg
	am.mu.RUnlock()

	if cfg == nil {
		return false
	}

	salt, err := hex.DecodeString(cfg.SaltHex)
	if err != nil {
		return false
	}
	expectedHash, err := hex.DecodeString(cfg.HashHex)
	if err != nil {
		return false
	}

	// Always run PBKDF2 even if username mismatches to avoid timing leaks
	dk, err := pbkdf2.Key(sha256.New, password, salt, cfg.Iterations, len(expectedHash))
	if err != nil {
		return false
	}

	userMatch := subtle.ConstantTimeCompare([]byte(username), []byte(cfg.Username)) == 1
	passMatch := subtle.ConstantTimeCompare(dk, expectedHash) == 1
	return userMatch && passMatch
}

func (am *AuthManager) CreateSession(username string) (string, time.Time, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", time.Time{}, err
	}
	token := hex.EncodeToString(b)
	exp := time.Now().Add(sessionTTL)

	am.mu.Lock()
	defer am.mu.Unlock()

	now := time.Now()
	for k, v := range am.sessions {
		if now.After(v.expiresAt) {
			delete(am.sessions, k)
		}
	}
	if len(am.sessions) >= maxSessions {
		// Evict oldest expiring session
		var oldestKey string
		var oldestExp time.Time
		for k, v := range am.sessions {
			if oldestKey == "" || v.expiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = v.expiresAt
			}
		}
		if oldestKey != "" {
			delete(am.sessions, oldestKey)
		}
	}

	am.sessions[token] = sessionEntry{username: username, expiresAt: exp}
	return token, exp, nil
}

func (am *AuthManager) ValidateRequest(r *http.Request) (string, bool) {
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return "", false
	}

	am.mu.RLock()
	entry, ok := am.sessions[c.Value]
	am.mu.RUnlock()
	if !ok {
		return "", false
	}
	if time.Now().After(entry.expiresAt) {
		am.mu.Lock()
		delete(am.sessions, c.Value)
		am.mu.Unlock()
		return "", false
	}
	return entry.username, true
}

func (am *AuthManager) DeleteSessionFromRequest(r *http.Request) {
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return
	}
	am.mu.Lock()
	delete(am.sessions, c.Value)
	am.mu.Unlock()
}

func (am *AuthManager) SetSessionCookie(w http.ResponseWriter, r *http.Request, token string, exp time.Time) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    token,
		Path:     "/",
		Expires:  exp,
		MaxAge:   int(sessionTTL.Seconds()),
		HttpOnly: true,
		Secure:   am.isSecureRequest(r),
		SameSite: http.SameSiteStrictMode,
	})
}

func (am *AuthManager) ClearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   am.isSecureRequest(r),
		SameSite: http.SameSiteStrictMode,
	})
}

func (am *AuthManager) isSecureRequest(r *http.Request) bool {
	if am.forceSecure {
		return true
	}
	if r.TLS != nil {
		return true
	}
	if strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		return true
	}
	return false
}

func (am *AuthManager) ClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	fromLoopback := ip != nil && ip.IsLoopback()

	if am.trustProxy || fromLoopback {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			candidate := strings.TrimSpace(parts[0])
			if candidate != "" {
				return candidate
			}
		}
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
			return xri
		}
	}
	return host
}

func (am *AuthManager) CheckRateLimit(ip string) (allowed bool, retryAfterSec int) {
	am.rateMu.Lock()
	defer am.rateMu.Unlock()

	now := time.Now()
	e, ok := am.rates[ip]
	if !ok {
		return true, 0
	}
	if now.Sub(e.windowStart) > rateLimitWindow {
		delete(am.rates, ip)
		return true, 0
	}
	if e.failures >= rateLimitMax {
		rem := rateLimitWindow - now.Sub(e.windowStart)
		sec := int(rem.Seconds()) + 1
		if sec < 1 {
			sec = 1
		}
		return false, sec
	}
	return true, 0
}

func (am *AuthManager) RecordLoginFailure(ip string) {
	am.rateMu.Lock()
	defer am.rateMu.Unlock()

	now := time.Now()
	if len(am.rates) >= maxRateLimitIPs {
		for k, v := range am.rates {
			if now.Sub(v.windowStart) > rateLimitWindow {
				delete(am.rates, k)
			}
		}
		if len(am.rates) >= maxRateLimitIPs {
			am.rates = make(map[string]*rateEntry)
		}
	}

	e, ok := am.rates[ip]
	if !ok || now.Sub(e.windowStart) > rateLimitWindow {
		am.rates[ip] = &rateEntry{failures: 1, windowStart: now}
		return
	}
	e.failures++
}

func (am *AuthManager) ResetRateLimit(ip string) {
	am.rateMu.Lock()
	delete(am.rates, ip)
	am.rateMu.Unlock()
}

func writeJSONAtomic(path string, v any, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	if err := os.Chmod(tmp, perm); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}
