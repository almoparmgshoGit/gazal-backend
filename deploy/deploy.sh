#!/bin/sh
# Pulls the latest code, builds, applies pending migrations, and restarts the API. Run as root:
#   sh /opt/gazal/deploy/deploy.sh
set -eu
APP=/opt/gazal
as_app() { sudo -u gazal -H sh -c "cd $APP && $1"; }

as_app "git pull --ff-only"
as_app "npm ci"
as_app "npm run build"
as_app "npm run db:migrate:prod"
systemctl restart gazal-api

sleep 3
if curl -fsS http://127.0.0.1:3000/ready >/dev/null; then
  echo "API is up."
else
  echo "API is not ready. Logs: journalctl -u gazal-api -n 50 --no-pager" >&2
  exit 1
fi
