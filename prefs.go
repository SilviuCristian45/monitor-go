package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"sync"
)

type Preferences struct {
	Pinned []string          `json:"pinned"`
	Labels map[string]string `json:"labels"`
}

type PrefsStore struct {
	path string
	mu   sync.RWMutex
	data Preferences
}

func NewPrefsStore(dataDir string) (*PrefsStore, error) {
	ps := &PrefsStore{
		path: filepath.Join(dataDir, "prefs.json"),
		data: Preferences{
			Pinned: []string{},
			Labels: map[string]string{},
		},
	}

	raw, err := os.ReadFile(ps.path)
	if err != nil {
		if os.IsNotExist(err) {
			return ps, nil
		}
		return nil, err
	}
	var p Preferences
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if p.Pinned == nil {
		p.Pinned = []string{}
	}
	if p.Labels == nil {
		p.Labels = map[string]string{}
	}
	ps.data = p
	return ps, nil
}

func (ps *PrefsStore) Get() Preferences {
	ps.mu.RLock()
	defer ps.mu.RUnlock()

	pinnedCopy := make([]string, len(ps.data.Pinned))
	copy(pinnedCopy, ps.data.Pinned)
	labelsCopy := make(map[string]string, len(ps.data.Labels))
	for k, v := range ps.data.Labels {
		labelsCopy[k] = v
	}
	return Preferences{Pinned: pinnedCopy, Labels: labelsCopy}
}

func (ps *PrefsStore) IsPinned(unit string) bool {
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	for _, p := range ps.data.Pinned {
		if p == unit {
			return true
		}
	}
	return false
}

func (ps *PrefsStore) SetPinned(unit string, pinned bool) error {
	ps.mu.Lock()
	defer ps.mu.Unlock()

	exists := false
	next := make([]string, 0, len(ps.data.Pinned)+1)
	for _, p := range ps.data.Pinned {
		if p == unit {
			exists = true
			if pinned {
				next = append(next, p)
			}
			continue
		}
		next = append(next, p)
	}
	if pinned && !exists {
		next = append(next, unit)
	}
	sort.Strings(next)
	ps.data.Pinned = next
	return writeJSONAtomic(ps.path, ps.data, 0600)
}

func (ps *PrefsStore) SetLabel(unit, label string) error {
	ps.mu.Lock()
	defer ps.mu.Unlock()

	if label == "" {
		delete(ps.data.Labels, unit)
	} else {
		ps.data.Labels[unit] = label
	}
	return writeJSONAtomic(ps.path, ps.data, 0600)
}
