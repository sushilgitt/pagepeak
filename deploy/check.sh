#!/bin/sh
# Diagnose the production stack. Run as root in /opt/pagepeak: sh deploy/check.sh
cd "$(dirname "$0")/.."
C="docker compose -f deploy/docker-compose.prod.yml --env-file .env"
echo "== Containers"; $C ps -a
echo; echo "== Database"
if $C exec -T db pg_isready -U pagepeak; then
  $C exec -T db psql -U pagepeak -d pagepeak -tAc 'select count(*) || '"' migrations applied'"' from "_prisma_migrations" where finished_at is not null'
  $C exec -T db psql -U pagepeak -d pagepeak -tAc 'select count(*) || '"' shops'"' from "Shop"'
fi
echo; echo "== App health"
$C exec -T app node -e "fetch('http://localhost:3000/healthz').then(r=>r.text()).then(console.log).catch(e=>console.log('app not answering:',e.message))" 2>&1
echo; echo "== Recent logs"; $C logs --tail=30 app caddy db 2>&1 | tail -60
