#!/usr/bin/env bash
set -euo pipefail

SERVER_HOST="${SERVER_HOST:-141.147.0.189}"
SERVER_USER="${SERVER_USER:-ubuntu}"
LOCAL_PORT="${LOCAL_PORT:-8787}"
REMOTE_PORT="${REMOTE_PORT:-8787}"
KEY_PATH="${1:-${SSH_KEY_PATH:-$HOME/.ssh/oracle.key}}"

if [[ ! -f "${KEY_PATH}" ]]; then
  echo "Eroare: nu am găsit cheia SSH la '${KEY_PATH}'."
  echo "Utilizare: $0 /cale/catre/cheia.key"
  exit 1
fi

chmod 600 "${KEY_PATH}"

echo "Deschid tunelul SSH către ${SERVER_USER}@${SERVER_HOST}..."
echo "Deschide în browser: http://127.0.0.1:${LOCAL_PORT}"
echo "Apasă Ctrl+C pentru a închide tunelul."

exec ssh -i "${KEY_PATH}" \
  -N \
  -o ServerAliveInterval=60 \
  -o ServerAliveCountMax=3 \
  -o ExitOnForwardFailure=yes \
  -L "127.0.0.1:${LOCAL_PORT}:127.0.0.1:${REMOTE_PORT}" \
  "${SERVER_USER}@${SERVER_HOST}"
