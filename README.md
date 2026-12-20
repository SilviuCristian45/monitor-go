# Service Monitor (Minimalist Systemd Dashboard)

Interfață web ultra-lightweight (~7 MB RAM) pentru monitorizarea și controlul (`start`, `stop`, `restart`, loguri `journalctl`) serviciilor `systemd` de pe acest server, protejată cu un singur cont privat și accesibilă exclusiv prin tunel SSH (fără porturi publice / fără domeniu).

## Compilare și configurare locală

Cu Go 1.24 sau mai nou, compilează binarul din rădăcina proiectului.

```bash
go build -o monitor .
```

Pentru pornire manuală, copiază `.env.example` în `.env` și editează valorile dorite. Aplicația citește variabilele exportate în mediu. În Bash, le poți încărca astfel.

```bash
cp .env.example .env
chmod 600 .env
# Editează .env înainte de a continua.
set -a
source ./.env
set +a
./monitor setup  # configurare inițială a contului
./monitor
```

## Instalare pe server (o singură dată)

Compilează binarul în directorul proiectului înainte de instalare.

```bash
cd /home/ubuntu/monitor
sudo ./install-service.sh
```
Serviciul `service-monitor.service` pornește automat la boot și ascultă doar local pe `127.0.0.1:8787` (cu limită `MemoryMax=64M`).

---

## Conectare de pe Windows (PowerShell)

### Varianta rapidă (cu scriptul `connect-monitor.ps1` + dublu-click pe Desktop)
1. **Descarcă scriptul pe Desktop (direct prin `ssh`, fără `scp`)** — copy-paste în PowerShell:
```powershell
ssh -i "$env:USERPROFILE\.ssh\oracle.key" ubuntu@141.147.0.189 "cat /home/ubuntu/monitor/connect-monitor.ps1" | Set-Content -Encoding UTF8 "$env:USERPROFILE\Desktop\connect-monitor.ps1"
```

2. **Opțional — creează scurtătura `Monitor.bat` pe Desktop (pentru dublu-click):**
```powershell
'@echo off
powershell -ExecutionPolicy Bypass -File "%USERPROFILE%\Desktop\connect-monitor.ps1"' | Set-Content -Encoding ASCII "$env:USERPROFILE\Desktop\Monitor.bat"
```

3. Apoi dai **dublu-click pe `Monitor.bat`** (sau rulezi `powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\Desktop\connect-monitor.ps1"`).
Scriptul:
1. Copiază automat cheia din `E:\chei-ssh\ssh-key-2026-11-13.key` în `%USERPROFILE%\.ssh\oracle.key` (dacă nu există deja).
2. Repară permisiunile NTFS ale cheii cu `icacls` (evită eroarea `UNPROTECTED PRIVATE KEY FILE`).
3. Deschide tunelul SSH pe `127.0.0.1:8787` și lansează automat browserul la **`http://127.0.0.1:8787`**.

### Varianta manuală (comenzi PowerShell)
Configurare inițială cheie (o singură dată):
```powershell
mkdir "$env:USERPROFILE\.ssh" -Force
copy "E:\chei-ssh\ssh-key-2026-11-13.key" "$env:USERPROFILE\.ssh\oracle.key"
icacls "$env:USERPROFILE\.ssh\oracle.key" /inheritance:r
icacls "$env:USERPROFILE\.ssh\oracle.key" /grant:r "$($env:USERNAME):R"
```

Pornire tunel SSH:
```powershell
ssh -i "$env:USERPROFILE\.ssh\oracle.key" -N -o ServerAliveInterval=60 -L 127.0.0.1:8787:127.0.0.1:8787 ubuntu@141.147.0.189
```
Apoi deschide în browser: **`http://127.0.0.1:8787`**

### Scurtătură opțională în `C:\Users\silvi\.ssh\config`
```sshconfig
Host monitor
    HostName 141.147.0.189
    User ubuntu
    IdentityFile ~/.ssh/oracle.key
    LocalForward 127.0.0.1:8787 127.0.0.1:8787
    ServerAliveInterval 60
    ServerAliveCountMax 3
```
După adăugare, rulezi doar:
```powershell
ssh -N monitor
```

---

## Conectare de pe Linux / macOS
```bash
./connect-monitor.sh /cale/catre/cheia.key
```

## Administrare pe server
- **Schimbă utilizatorul sau parola:**
  ```bash
  sudo /home/ubuntu/monitor/monitor setup --data-dir /home/ubuntu/monitor/data
  sudo systemctl restart service-monitor.service
  ```
- **Status și loguri serviciu:**
  ```bash
  sudo systemctl status service-monitor.service
  sudo journalctl -u service-monitor.service -n 50 --no-pager
  ```
