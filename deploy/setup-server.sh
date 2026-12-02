#!/bin/sh
# One-time setup of a fresh Ubuntu 22.04/24.04 server for the Gazal API (staging), without Docker:
# Node.js 24, PostgreSQL, Caddy (HTTPS), a systemd service, and a .env with fresh random secrets.
#
# The code must already be cloned to /opt/gazal. Run as root:
#   sh /opt/gazal/deploy/setup-server.sh api.example.com https://admin.example.com
set -eu

DOMAIN="${1:?usage: setup-server.sh <api domain> [comma-separated https origins of the admin panel]}"
ORIGINS="${2:-}"
APP=/opt/gazal
DATA=/var/lib/gazal

[ "$(id -u)" = 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
[ -f "$APP/package.json" ] || { echo "Clone the backend to $APP first." >&2; exit 1; }

echo "==> Packages: Node.js 24, PostgreSQL, Caddy"
apt-get update
apt-get install -y curl ca-certificates gnupg openssl debian-keyring debian-archive-keyring apt-transport-https
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi
apt-get install -y postgresql
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
fi

echo "==> System user and folders"
id gazal >/dev/null 2>&1 || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin gazal
mkdir -p "$DATA/uploads"
chown -R gazal:gazal "$APP" "$DATA"
chmod 750 "$DATA"

echo "==> Database"
systemctl enable --now postgresql
if [ -f "$APP/.env" ]; then
  echo "$APP/.env already exists: keeping its secrets and database password."
else
  PG_PASSWORD="$(openssl rand -hex 24)"
  # The password goes through stdin, never the process list.
  sudo -u postgres psql -v ON_ERROR_STOP=1 -q <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gazal') THEN CREATE ROLE gazal LOGIN; END IF;
END \$\$;
ALTER ROLE gazal WITH PASSWORD '${PG_PASSWORD}';
SQL
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname = 'gazal'" | grep -q 1 \
    || sudo -u postgres createdb -O gazal gazal

  rand() { openssl rand -base64 "$1" | tr '+/' '-_' | tr -d '=\n'; }
  umask 077
  cat > "$APP/.env" <<EOF
# Gazal API, staging. Private (chmod 600). Back it up somewhere safe: losing DATA_ENCRYPTION_KEY
# makes stored IBANs / national IDs unreadable.

# Staging runs NODE_ENV=development because payments are still the mock gateway
# (production refuses to start with it). API docs stay off.
NODE_ENV=development
ENABLE_API_DOCS=false
PORT=3000
# Caddy is the one proxy in front
TRUST_PROXY=1
UPLOAD_DIR=${DATA}/uploads

# PostgreSQL on this server, reached over localhost only, so no TLS on this hop.
DATABASE_URL=postgresql://gazal:${PG_PASSWORD}@127.0.0.1:5432/gazal?sslmode=disable
DATABASE_POOL_MAX=10

JWT_ACCESS_SECRET=$(rand 48)
JWT_ISSUER=gazal-api
JWT_AUDIENCE=gazal-app
ACCESS_TOKEN_TTL=15m
REFRESH_TOKEN_TTL=30d
REFRESH_ABSOLUTE_TTL=90d

OTP_PEPPER=$(rand 48)
DATA_ENCRYPTION_KEY=$(openssl rand -base64 32)

PAYMENT_PROVIDER=mock
PAYMENT_WEBHOOK_SECRET=$(rand 48)

# Real SMS on a public server: with 'console' the API would hand out login codes to anyone.
SMS_PROVIDER=authentica
AUTHENTICA_API_KEY=
AUTHENTICA_METHOD=sms

CORS_ORIGINS=${ORIGINS}
SETTLEMENT_HOURS=24
EOF
  chown gazal:gazal "$APP/.env"
  chmod 600 "$APP/.env"
fi

echo "==> Service and HTTPS"
install -m 644 "$APP/deploy/gazal-api.service" /etc/systemd/system/gazal-api.service
sed "s/^API_DOMAIN {/${DOMAIN} {/" "$APP/deploy/Caddyfile" > /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable gazal-api
systemctl reload caddy || systemctl restart caddy

if command -v ufw >/dev/null; then
  ufw allow OpenSSH >/dev/null && ufw allow 80/tcp >/dev/null && ufw allow 443 >/dev/null
  ufw --force enable >/dev/null
fi

echo
echo "Done. Next:"
echo "  1) nano $APP/.env        # set AUTHENTICA_API_KEY"
echo "  2) sh $APP/deploy/deploy.sh"
