#!/usr/bin/env bash
# Installs or updates the Household Budget app on a Debian 12 machine. Safe to run again.
#
# First install: run by cloud-init on the new VM (see proxmox-create-vm.sh).
# Update later:  sudo budget-update
#
# What it sets up:
#   - Node.js (official tarball, checksum verified), PostgreSQL (unix socket only, no network)
#   - the app under /opt/budget, run by an unprivileged user as a hardened systemd service
#   - secrets in /etc/budget/env, generated once and never overwritten
#   - firewall (SSH only), automatic security updates, SSH password login off
#   - nightly encrypted database backups, 14 days kept
#   - the cloudflared package, ready for you to attach a tunnel token

set -euo pipefail

APP_DIR=/opt/budget
ENV_DIR=/etc/budget
ENV_FILE="$ENV_DIR/env"
APP_USER=budget
NODE_MAJOR="${NODE_MAJOR:-22}"
TZ_NAME="${TZ_NAME:-Asia/Nicosia}"
REF="${REF:-main}"
REPO_URL="${REPO_URL:-}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

install_packages() {
  log "Installing system packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    postgresql git curl ca-certificates openssl xz-utils age ufw unattended-upgrades
  cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
  timedatectl set-timezone "$TZ_NAME" || true
}

install_node() {
  local arch base sums file ver tmp
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) die "Unsupported CPU: $(uname -m)" ;;
  esac
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  sums="$(curl -fsSL "$base/SHASUMS256.txt")"
  file="$(awk -v a="linux-${arch}.tar.xz" '$2 ~ a"$" {print $2}' <<<"$sums")"
  [ -n "$file" ] || die "Could not find a Node ${NODE_MAJOR} download"
  ver="${file#node-}"
  ver="${ver%-linux-"${arch}".tar.xz}"
  if [ -x /usr/local/bin/node ] && [ "$(/usr/local/bin/node -v)" = "$ver" ]; then
    log "Node $ver already installed"
    return
  fi
  log "Installing Node $ver"
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/$file" "$base/$file"
  (cd "$tmp" && grep " $file\$" <<<"$sums" | sha256sum -c -)
  rm -rf /opt/node
  mkdir -p /opt/node
  tar -xJf "$tmp/$file" -C /opt/node --strip-components=1
  ln -sf /opt/node/bin/node /usr/local/bin/node
  ln -sf /opt/node/bin/npm /usr/local/bin/npm
  ln -sf /opt/node/bin/npx /usr/local/bin/npx
  rm -rf "$tmp"
}

setup_database() {
  log "Configuring PostgreSQL"
  id -u "$APP_USER" >/dev/null 2>&1 ||
    useradd --system --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$APP_USER"

  # No TCP listener at all: the app talks to the database over a local socket.
  for dir in /etc/postgresql/*/main/conf.d; do
    [ -d "$dir" ] && printf "listen_addresses = ''\n" > "$dir/90-budget.conf"
  done
  systemctl enable postgresql >/dev/null
  systemctl restart postgresql

  # Wait until the socket accepts connections.
  for _ in $(seq 1 30); do
    (cd /tmp && runuser -u postgres -- psql -Atqc 'SELECT 1' >/dev/null 2>&1) && break
    sleep 1
  done

  (
    cd /tmp
    runuser -u postgres -- psql -Atqc "SELECT 1 FROM pg_roles WHERE rolname='$APP_USER'" | grep -q 1 ||
      runuser -u postgres -- createuser "$APP_USER"
    runuser -u postgres -- psql -Atqc "SELECT 1 FROM pg_database WHERE datname='budget'" | grep -q 1 ||
      runuser -u postgres -- createdb --owner="$APP_USER" budget
  )
}

write_env() {
  mkdir -p "$ENV_DIR"
  chown root:"$APP_USER" "$ENV_DIR"
  chmod 750 "$ENV_DIR"
  if [ -f "$ENV_FILE" ]; then
    log "Keeping existing $ENV_FILE"
    return
  fi
  log "Creating $ENV_FILE with new secrets"
  (
    umask 077
    cat > "$ENV_FILE" <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
COOKIE_SECURE=true
TRUST_PROXY=true
APP_NAME="Household Budget"
DATABASE_URL=postgresql://${APP_USER}@/budget?host=/var/run/postgresql
APP_KEY=$(openssl rand -base64 32)
EOF
  )
  chown root:"$APP_USER" "$ENV_FILE"
  chmod 640 "$ENV_FILE"
}

deploy_app() {
  log "Deploying the app"
  if [ -d "$APP_DIR/.git" ]; then
    git -C "$APP_DIR" fetch --depth 1 origin "$REF"
    git -C "$APP_DIR" reset --hard FETCH_HEAD
  else
    [ -n "$REPO_URL" ] || die "REPO_URL is not set"
    git clone --depth 1 --branch "$REF" "$REPO_URL" "$APP_DIR"
  fi
  # Code is owned by root so the service cannot change its own files.
  chown -R root:root "$APP_DIR"
  (cd "$APP_DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
}

install_service() {
  log "Installing the systemd service"
  cat > /etc/systemd/system/budget.service <<'EOF'
[Unit]
Description=Household Budget app
After=network.target postgresql.service
Requires=postgresql.service

[Service]
User=budget
Group=budget
WorkingDirectory=/opt/budget
EnvironmentFile=/etc/budget/env
ExecStart=/usr/local/bin/node /opt/budget/src/index.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=true
LockPersonality=true
SystemCallArchitectures=native
CapabilityBoundingSet=
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable budget >/dev/null
  systemctl restart budget

  for _ in $(seq 1 30); do
    if curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1; then
      log "App is up"
      return
    fi
    sleep 1
  done
  journalctl -u budget --no-pager -n 30 >&2 || true
  die "The app did not become healthy within 30 seconds"
}

install_helpers() {
  log "Installing helper commands and the nightly backup"

  cat > /usr/local/sbin/budget-admin <<'EOF'
#!/bin/bash
# Admin commands: create-household, create-user, set-password, reset-2fa
set -euo pipefail
set -a
. /etc/budget/env
set +a
cd /opt/budget
exec runuser -u budget -- node src/cli.js "$@"
EOF

  cat > /usr/local/sbin/budget-bank-setup <<'EOF'
#!/bin/bash
# Connects the app to your Enable Banking application.
#   sudo budget-bank-setup --app-id <uuid> --key-file <path to .pem> --public-url https://budget.example.com
set -euo pipefail
app_id=""
key_file=""
public_url=""
while [ $# -gt 0 ]; do
  case "$1" in
    --app-id) app_id="${2:-}"; shift 2 ;;
    --key-file) key_file="${2:-}"; shift 2 ;;
    --public-url) public_url="${2:-}"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ "$app_id" =~ ^[0-9a-fA-F-]{36}$ ]] || { echo "--app-id must be the application ID (a UUID)" >&2; exit 2; }
[[ "$public_url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo "--public-url must look like https://budget.example.com (no path at the end)" >&2; exit 2; }
[ -r "$key_file" ] || { echo "Cannot read the key file: $key_file" >&2; exit 2; }
openssl pkey -in "$key_file" -noout 2>/dev/null || { echo "That file is not a private key in PEM format" >&2; exit 2; }

install -o root -g budget -m 640 "$key_file" /etc/budget/enablebanking.pem

set_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  grep -v "^${key}=" /etc/budget/env > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  install -o root -g budget -m 640 "$tmp" /etc/budget/env
  rm -f "$tmp"
}
set_env ENABLE_BANKING_APP_ID "$app_id"
set_env ENABLE_BANKING_KEY_FILE /etc/budget/enablebanking.pem
set_env PUBLIC_URL "$public_url"

systemctl restart budget
sleep 3
echo "Saved. Checking the connection to Enable Banking..."
/usr/local/sbin/budget-admin bank-check || echo "(see the message above)"
echo
echo "You can delete the original key file now: $key_file"
EOF

  cat > /usr/local/sbin/budget-backup <<'EOF'
#!/bin/bash
# Encrypted dump of the database. Only the public key lives on this machine.
set -euo pipefail
dest=/var/backups/budget
mkdir -p "$dest"
chmod 700 "$dest"
out="$dest/budget-$(date +%Y%m%d-%H%M%S).dump.age"
cd /tmp
runuser -u postgres -- pg_dump --format=custom budget | age -R /etc/budget/backup.age.pub -o "$out.part"
mv "$out.part" "$out"
chmod 600 "$out"
find "$dest" -name 'budget-*.dump.age' -mtime +14 -delete
# Optional: copy off this machine. Put a script at /etc/budget/offsite.sh that takes the file path.
if [ -x /etc/budget/offsite.sh ]; then /etc/budget/offsite.sh "$out"; fi
echo "Backup written: $out"
EOF

  cat > /usr/local/sbin/budget-update <<'EOF'
#!/bin/bash
# Backs up, then pulls the latest code and restarts. Take a Proxmox snapshot first for a full rollback.
set -euo pipefail
/usr/local/sbin/budget-backup
exec bash /opt/budget/deploy/guest-install.sh
EOF
  chmod 750 /usr/local/sbin/budget-admin /usr/local/sbin/budget-backup /usr/local/sbin/budget-update /usr/local/sbin/budget-bank-setup

  cat > /etc/systemd/system/budget-backup.service <<'EOF'
[Unit]
Description=Household Budget nightly backup

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/budget-backup
EOF
  cat > /etc/systemd/system/budget-backup.timer <<'EOF'
[Unit]
Description=Household Budget nightly backup

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now budget-backup.timer >/dev/null

  # One-time backup key pair. The secret half is written once for you to copy, never used here.
  if [ ! -f /etc/budget/backup.age.pub ]; then
    local keys
    keys="$(age-keygen 2>/dev/null)"
    grep '^# public key:' <<<"$keys" | sed 's/^# public key: //' > /etc/budget/backup.age.pub
    (
      umask 077
      grep -v '^#' <<<"$keys" > /root/budget-backup-secret-key.txt
    )
    log "Backup key created. Copy /root/budget-backup-secret-key.txt to your password manager, then delete it."
  fi
}

harden_system() {
  log "Firewall and SSH"
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw allow 22/tcp >/dev/null
  ufw --force enable >/dev/null

  # Turn off password SSH only if a key is already in place, so we never lock you out.
  if compgen -G "/home/*/.ssh/authorized_keys" >/dev/null && [ -s "$(compgen -G '/home/*/.ssh/authorized_keys' | head -n1)" ]; then
    mkdir -p /etc/ssh/sshd_config.d
    printf 'PasswordAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/90-budget.conf
    systemctl reload ssh || systemctl reload sshd || true
  else
    log "No SSH key found, so SSH password login was left as it is"
  fi
}

install_cloudflared() {
  command -v cloudflared >/dev/null && return
  log "Installing cloudflared (not connected yet)"
  install -m 0755 -d /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cloudflared
}

summary() {
  cat <<'EOF'

====================================================================
 Household Budget is installed and running on 127.0.0.1:3000
====================================================================
 Next steps (run on this VM):

 1. Create your household and the two logins:
      sudo budget-admin create-household "Antoniou"
      sudo budget-admin create-user --household "Antoniou" --email you@example.com --name "Polys" --role owner
      sudo budget-admin create-user --household "Antoniou" --email her@example.com --name "Ariana" --role member

 2. Connect the private tunnel. In Cloudflare Zero Trust create a tunnel with
    a public hostname pointing to http://localhost:3000, copy its token, then:
      sudo cloudflared service install <TOKEN>

 3. Bank sync (after you register the application at enablebanking.com, see the README):
      sudo budget-bank-setup --app-id <ID> --key-file <your .pem> --public-url https://<your hostname>

 4. Save these off this machine, then delete the key file:
      /root/budget-backup-secret-key.txt   (restores backups)
      /etc/budget/env                       (keep a copy; APP_KEY protects 2FA seeds)

 Update later:   sudo budget-update
 Backup now:     sudo budget-backup
====================================================================
EOF
}

main() {
  [ "$(id -u)" -eq 0 ] || die "Run as root"
  cd /tmp
  # When updating, take the repository address from the existing checkout.
  if [ -z "$REPO_URL" ] && [ -d "$APP_DIR/.git" ]; then
    REPO_URL="$(git -C "$APP_DIR" remote get-url origin)"
  fi
  install_packages
  install_node
  setup_database
  write_env
  deploy_app
  install_service
  install_helpers
  harden_system
  install_cloudflared
  summary
}

# Everything above is defined before anything runs, so updating this file mid-run is safe.
main "$@"; exit $?
