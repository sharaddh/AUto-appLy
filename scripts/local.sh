#!/usr/bin/env bash
# Linux user services. No boot-time installation or changes to system Docker.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root/whatsapp-controller"
export PATH="$PWD/.runtime/bin:$PATH"
runtime="/run/user/$(id -u)/autoapply"
export DOCKER_HOST="unix://$runtime/docker.sock"

start_service() {
  local unit=$1 dir=$2
  shift 2
  if ! systemctl --user is-active --quiet "$unit"; then
    systemd-run --user --collect --unit="$unit" --working-directory="$dir" \
      --property=Restart=on-failure --setenv=PATH="$PATH" --setenv=XDG_RUNTIME_DIR="$runtime" "$@"
  fi
}

case "${1:-status}" in
  start)
    test -f .env && test -f ../wellfound-auto-apply/.env || { echo "Configure both .env files first"; exit 1; }
    test -f dist/index.js || npm run build
    mkdir -pm700 "$runtime" data/webhook
    if ! docker info >/dev/null 2>&1; then
      start_service autoapply-engine "$PWD" "$(command -v dockerd-rootless.sh)" \
        --data-root "$PWD/.runtime/engine" --host "$DOCKER_HOST"
      for attempt in {1..30}; do
        if docker info >/dev/null 2>&1; then break; fi
        sleep 1
      done
    fi
    docker-compose -f docker-compose.yml -f compose.linux.yml up -d
    start_service autoapply-dashboard "$root/wellfound-auto-apply" "$(command -v node)" src/index.js dashboard
    start_service autoapply-controller "$PWD" "$(command -v node)" dist/index.js
    ;;
  stop)
    for unit in autoapply-controller autoapply-dashboard; do
      if systemctl --user is-active --quiet "$unit"; then systemctl --user stop "$unit"; fi
    done
    if docker info >/dev/null 2>&1; then
      docker-compose -f docker-compose.yml -f compose.linux.yml stop
    fi
    if systemctl --user is-active --quiet autoapply-engine; then systemctl --user stop autoapply-engine; fi
    ;;
  status)
    docker ps --format '{{.Names}} {{.Status}}'
    curl -fsS --max-time 5 http://127.0.0.1:3141/api/stats
    echo
    curl --fail-with-body -sS --max-time 15 http://127.0.0.1:4310/ready
    echo
    ;;
  *) echo "Usage: bash scripts/local.sh start|stop|status" >&2; exit 2 ;;
esac
