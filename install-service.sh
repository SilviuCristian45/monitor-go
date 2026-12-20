#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_PATH="${APP_DIR}/monitor"
DATA_DIR="${APP_DIR}/data"
SERVICE_NAME="service-monitor.service"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}"
LISTEN_ADDR="${LISTEN_ADDR:-127.0.0.1:8787}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Rulează acest script cu sudo: sudo $0"
  exit 1
fi

if [[ ! -x "${BIN_PATH}" ]]; then
  echo "Eroare: binarul ${BIN_PATH} nu există sau nu este executabil."
  exit 1
fi

if [[ ! -f "${DATA_DIR}/auth.json" ]]; then
  echo "Nu există încă un cont configurat. Pornesc configurarea interactivă..."
  "${BIN_PATH}" setup --data-dir "${DATA_DIR}"
fi

chmod 700 "${DATA_DIR}"
chmod 600 "${DATA_DIR}/auth.json"

cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=Personal Minimalist Systemd Service Monitor
After=network.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart=${BIN_PATH} --listen ${LISTEN_ADDR} --data-dir ${DATA_DIR} --self-unit ${SERVICE_NAME}
Restart=on-failure
RestartSec=3

# Limite stricte de resurse (ideal pentru VM cu 1GB RAM)
MemoryMax=64M
CPUQuota=20%
PrivateTmp=yes
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}"
sleep 1
systemctl --no-pager --lines=5 status "${SERVICE_NAME}" || true

echo ""
echo "=== Instalare completă ==="
echo "Monitorul ascultă local pe: http://${LISTEN_ADDR}"
echo ""
echo "Opțiunea 1 (Caddy reverse proxy cu HTTPS automat):"
echo "  monitor.domeniul-tau.ro {"
echo "      reverse_proxy ${LISTEN_ADDR}"
echo "  }"
echo ""
echo "Opțiunea 2 (Tunel SSH securizat, fără să expui niciun port public):"
echo "  ssh -L 8787:${LISTEN_ADDR} ubuntu@<IP-SERVER>"
echo "  apoi deschide în browser: http://localhost:8787"
echo ""
echo "Pentru a schimba utilizatorul sau parola oricând:"
echo "  sudo ${BIN_PATH} setup --data-dir ${DATA_DIR} && sudo systemctl restart ${SERVICE_NAME}"
