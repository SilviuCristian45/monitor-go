package main

import (
	"bufio"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type SystemMetrics struct {
	Hostname     string  `json:"hostname"`
	UptimeSec    int64   `json:"uptime_sec"`
	CPUCores     int     `json:"cpu_cores"`
	CPUPercent   float64 `json:"cpu_percent"`
	Load1        float64 `json:"load1"`
	Load5        float64 `json:"load5"`
	Load15       float64 `json:"load15"`
	MemTotalMB   int64   `json:"mem_total_mb"`
	MemUsedMB    int64   `json:"mem_used_mb"`
	MemAvailMB   int64   `json:"mem_avail_mb"`
	MemPercent   float64 `json:"mem_percent"`
	DiskTotalGB  float64 `json:"disk_total_gb"`
	DiskUsedGB   float64 `json:"disk_used_gb"`
	DiskPercent  float64 `json:"disk_percent"`
	Timestamp    int64   `json:"timestamp"`
}

type MetricsCollector struct {
	mu           sync.Mutex
	lastIdle     uint64
	lastTotal    uint64
	lastCPUPct   float64
	hasLastCPU   bool
}

func NewMetricsCollector() *MetricsCollector {
	mc := &MetricsCollector{}
	idle, total, ok := readProcStat()
	if ok {
		mc.lastIdle = idle
		mc.lastTotal = total
		mc.hasLastCPU = true
	}
	return mc
}

func (mc *MetricsCollector) Collect() SystemMetrics {
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "localhost"
	}

	m := SystemMetrics{
		Hostname:  hostname,
		CPUCores:  runtime.NumCPU(),
		Timestamp: time.Now().Unix(),
	}

	m.UptimeSec = readUptime()
	m.Load1, m.Load5, m.Load15 = readLoadAvg()
	m.CPUPercent = mc.readCPUPercent()

	totalKB, availKB := readMemInfo()
	if totalKB > 0 {
		usedKB := totalKB - availKB
		if usedKB < 0 {
			usedKB = 0
		}
		m.MemTotalMB = totalKB / 1024
		m.MemUsedMB = usedKB / 1024
		m.MemAvailMB = availKB / 1024
		m.MemPercent = round1(float64(usedKB) / float64(totalKB) * 100.0)
	}

	totalB, usedB := readDiskUsage("/")
	if totalB > 0 {
		const gb = 1024.0 * 1024.0 * 1024.0
		m.DiskTotalGB = round1(float64(totalB) / gb)
		m.DiskUsedGB = round1(float64(usedB) / gb)
		m.DiskPercent = round1(float64(usedB) / float64(totalB) * 100.0)
	}

	return m
}

func (mc *MetricsCollector) readCPUPercent() float64 {
	idle, total, ok := readProcStat()
	if !ok {
		return 0
	}

	mc.mu.Lock()
	defer mc.mu.Unlock()

	if !mc.hasLastCPU {
		mc.lastIdle = idle
		mc.lastTotal = total
		mc.hasLastCPU = true
		return 0
	}

	deltaTotal := total - mc.lastTotal
	deltaIdle := idle - mc.lastIdle
	if deltaTotal == 0 {
		return mc.lastCPUPct
	}

	mc.lastIdle = idle
	mc.lastTotal = total

	usage := (1.0 - float64(deltaIdle)/float64(deltaTotal)) * 100.0
	if usage < 0 {
		usage = 0
	}
	if usage > 100 {
		usage = 100
	}
	mc.lastCPUPct = round1(usage)
	return mc.lastCPUPct
}

func readProcStat() (idle, total uint64, ok bool) {
	f, err := os.Open("/proc/stat")
	if err != nil {
		return 0, 0, false
	}
	defer f.Close()

	sc := bufio.NewScanner(f)
	if !sc.Scan() {
		return 0, 0, false
	}
	fields := strings.Fields(sc.Text())
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, false
	}

	var vals []uint64
	for _, s := range fields[1:] {
		v, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			return 0, 0, false
		}
		vals = append(vals, v)
		total += v
	}
	// idle + iowait
	idle = vals[3]
	if len(vals) > 4 {
		idle += vals[4]
	}
	return idle, total, true
}

func readUptime() int64 {
	data, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0
	}
	return int64(v)
}

func readLoadAvg() (l1, l5, l15 float64) {
	data, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0, 0, 0
	}
	fields := strings.Fields(string(data))
	if len(fields) < 3 {
		return 0, 0, 0
	}
	l1, _ = strconv.ParseFloat(fields[0], 64)
	l5, _ = strconv.ParseFloat(fields[1], 64)
	l15, _ = strconv.ParseFloat(fields[2], 64)
	return l1, l5, l15
}

func readMemInfo() (totalKB, availKB int64) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	defer f.Close()

	var freeKB, buffersKB, cachedKB int64
	var hasAvail bool

	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		val, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil {
			continue
		}
		switch fields[0] {
		case "MemTotal:":
			totalKB = val
		case "MemAvailable:":
			availKB = val
			hasAvail = true
		case "MemFree:":
			freeKB = val
		case "Buffers:":
			buffersKB = val
		case "Cached:":
			cachedKB = val
		}
	}
	if !hasAvail {
		availKB = freeKB + buffersKB + cachedKB
	}
	return totalKB, availKB
}

func readDiskUsage(path string) (totalBytes, usedBytes uint64) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0
	}
	bsize := uint64(st.Bsize)
	totalBytes = st.Blocks * bsize
	freeBytes := st.Bfree * bsize
	if totalBytes >= freeBytes {
		usedBytes = totalBytes - freeBytes
	}
	return totalBytes, usedBytes
}

func round1(v float64) float64 {
	return float64(int(v*10+0.5)) / 10.0
}
