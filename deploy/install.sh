#!/bin/sh
# One-time server setup and every later update. Run as root in /opt/pagepeak.
set -eu
cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker..."
  curl -fsSL https://get.docker.com | sh
fi

# Something else on 80/443 would stop Caddy from getting a certificate.
for port in 80 443; do
  if ss -ltnp 2>/dev/null | grep -q ":$port " && ! docker ps --format '{{.Names}}' | grep -q caddy; then
    echo "Port $port is already in use:"; ss -ltnp | grep ":$port "
    echo "Stop that service (or put PagePeak behind it) and run this again."; exit 1
  fi
done

[ -f .env ] || { echo "Missing /opt/pagepeak/.env"; exit 1; }
chmod 600 .env
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then ufw allow 80/tcp; ufw allow 443/tcp; fi

docker compose -f deploy/docker-compose.prod.yml --env-file .env up -d --build
docker image prune -f >/dev/null
echo
echo "Waiting for the app..."
for i in $(seq 1 60); do
  if curl -fsS -o /dev/null "https://$(grep '^APP_HOST=' .env | cut -d= -f2)/healthz"; then echo "Live: https://$(grep '^APP_HOST=' .env | cut -d= -f2)"; exit 0; fi
  sleep 5
done
echo "Not answering yet. Logs: docker compose -f deploy/docker-compose.prod.yml logs --tail=100 app caddy"
exit 1
