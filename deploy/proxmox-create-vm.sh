#!/usr/bin/env bash
# Creates a Debian 12 VM on this Proxmox host that installs the Household Budget app on first boot.
# Run as root on the Proxmox host. Read it first; it only creates one VM and one cloud-init file.
#
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/<you>/<repo>/main/deploy/proxmox-create-vm.sh)"
#
# Every question can be pre-answered with an environment variable, for example:
#   REPO_URL=https://github.com/you/household-budget VMID=210 bash proxmox-create-vm.sh

set -euo pipefail

IMAGE_BASE="https://cloud.debian.org/images/cloud/bookworm/latest"
IMAGE_NAME="debian-12-genericcloud-amd64.qcow2"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# ask VAR "Question" default  -- keeps a value already set in the environment.
ask() {
  local var="$1" prompt="$2" def="$3" reply=""
  if [ -n "${!var:-}" ]; then return; fi
  read -r -p "$prompt [$def]: " reply </dev/tty 2>/dev/null || reply=""
  printf -v "$var" '%s' "${reply:-$def}"
}

check_host() {
  [ "$(id -u)" -eq 0 ] || die "Run as root on the Proxmox host"
  for cmd in qm pvesm pvesh pveversion wget sha512sum; do
    command -v "$cmd" >/dev/null || die "Missing command: $cmd (is this a Proxmox host?)"
  done
  local major
  major="$(pveversion | sed -n 's|^pve-manager/\([0-9]*\)\..*|\1|p')"
  [ "${major:-0}" -ge 8 ] || die "Proxmox VE 8 or newer is required"
}

gather_answers() {
  local next_id default_storage
  next_id="$(pvesh get /cluster/nextid)"
  default_storage="$(pvesm status --content images | awk 'NR>1 && $3=="active" {print $1; exit}')"

  ask VMID "VM ID" "$next_id"
  ask VM_NAME "VM name" "budget"
  ask STORAGE "Storage for the VM disk" "${default_storage:-local-lvm}"
  ask SNIPPET_STORAGE "Storage for the cloud-init file (needs 'snippets')" "local"
  ask BRIDGE "Network bridge" "vmbr0"
  ask CORES "CPU cores" "2"
  ask MEMORY "Memory in MB" "2048"
  ask DISK_GB "Disk size in GB" "20"
  ask IPCONFIG "Network (ip=dhcp, or ip=192.168.1.50/24,gw=192.168.1.1)" "ip=dhcp"
  ask REPO_URL "HTTPS address of the code repository" ""
  ask REF "Branch or tag to install" "main"
  ask SSH_KEY "Your SSH public key (paste the whole line)" ""

  [[ "$VMID" =~ ^[0-9]+$ ]] || die "VM ID must be a number"
  [[ "$CORES" =~ ^[0-9]+$ && "$MEMORY" =~ ^[0-9]+$ && "$DISK_GB" =~ ^[0-9]+$ ]] || die "Cores, memory and disk must be numbers"
  [[ "$VM_NAME" =~ ^[A-Za-z0-9-]+$ ]] || die "VM name may only use letters, digits and dashes"
  [[ "$REPO_URL" =~ ^https://[A-Za-z0-9._/~@:-]+$ ]] || die "Repository must be an https:// address"
  [[ "$REF" =~ ^[A-Za-z0-9._/-]+$ ]] || die "Branch or tag has odd characters"
  [[ "$IPCONFIG" =~ ^ip=[A-Za-z0-9./:,=-]+$ ]] || die "Network setting is not valid"
  [[ "$SSH_KEY" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-[a-z0-9]+)\ [A-Za-z0-9+/=]+(\ [^\'\"\\]*)?$ ]] ||
    die "A valid SSH public key is required (logins are by key only)"
  qm status "$VMID" >/dev/null 2>&1 && die "VM $VMID already exists"
  pvesm status | awk 'NR>1 {print $1}' | grep -qx "$STORAGE" || die "Storage '$STORAGE' not found"
  pvesm status | awk 'NR>1 {print $1}' | grep -qx "$SNIPPET_STORAGE" || die "Storage '$SNIPPET_STORAGE' not found"
}

confirm() {
  cat <<EOF

About to create:
  VM $VMID "$VM_NAME": $CORES cores, ${MEMORY} MB RAM, ${DISK_GB} GB disk on $STORAGE, bridge $BRIDGE, $IPCONFIG
  Debian 12 cloud image, downloaded and checksum-checked
  Installs $REPO_URL ($REF) on first boot
EOF
  local reply=""
  if [ "${ASSUME_YES:-}" != "1" ]; then
    read -r -p "Continue? [y/N]: " reply </dev/tty 2>/dev/null || reply=""
    [[ "$reply" =~ ^[Yy]$ ]] || die "Cancelled"
  fi
}

ensure_snippets() {
  if pvesm status --content snippets | awk 'NR>1 {print $1}' | grep -qx "$SNIPPET_STORAGE"; then return; fi
  local current reply=""
  current="$(pvesh get "/storage/$SNIPPET_STORAGE" --output-format json | grep -o '"content":"[^"]*"' | cut -d'"' -f4)"
  echo "Storage '$SNIPPET_STORAGE' does not allow snippets (cloud-init files)."
  if [ "${ASSUME_YES:-}" != "1" ]; then
    read -r -p "Add 'snippets' to its content types? [y/N]: " reply </dev/tty 2>/dev/null || reply=""
    [[ "$reply" =~ ^[Yy]$ ]] || die "Enable snippets on '$SNIPPET_STORAGE' (Datacenter > Storage) and run again"
  fi
  pvesm set "$SNIPPET_STORAGE" --content "${current:+$current,}snippets"
}

download_image() {
  local dir
  dir="$(mktemp -d /var/tmp/budget-image.XXXXXX)"
  IMAGE_DIR="$dir"
  log "Downloading the Debian 12 cloud image"
  wget -q --show-progress -O "$dir/$IMAGE_NAME" "$IMAGE_BASE/$IMAGE_NAME"
  wget -q -O "$dir/SHA512SUMS" "$IMAGE_BASE/SHA512SUMS"
  (cd "$dir" && grep " $IMAGE_NAME\$" SHA512SUMS | sha512sum -c -) || die "Image checksum did not match"
}

write_cloud_init() {
  local path
  path="$(pvesm path "$SNIPPET_STORAGE:snippets/budget-$VMID.yml")"
  log "Writing cloud-init file"
  cat > "$path" <<EOF
#cloud-config
hostname: $VM_NAME
manage_etc_hosts: true
timezone: Asia/Nicosia
users:
  - name: budgetadmin
    groups: [sudo]
    shell: /bin/bash
    sudo: ALL=(ALL) NOPASSWD:ALL
    lock_passwd: true
    ssh_authorized_keys:
      - $SSH_KEY
package_update: true
packages: [git, ca-certificates, curl, qemu-guest-agent]
runcmd:
  - [systemctl, enable, --now, qemu-guest-agent]
  - [bash, -c, "git clone --depth 1 --branch $REF $REPO_URL /opt/budget && REPO_URL=$REPO_URL REF=$REF bash /opt/budget/deploy/guest-install.sh >> /var/log/budget-install.log 2>&1"]
EOF
  chmod 600 "$path"
}

create_vm() {
  log "Creating VM $VMID"
  qm create "$VMID" --name "$VM_NAME" --memory "$MEMORY" --cores "$CORES" \
    --net0 "virtio,bridge=$BRIDGE" --scsihw virtio-scsi-single --ostype l26 \
    --agent enabled=1 --onboot 1 --serial0 socket --vga serial0
  qm set "$VMID" --scsi0 "$STORAGE:0,import-from=$IMAGE_DIR/$IMAGE_NAME,discard=on,ssd=1"
  qm resize "$VMID" scsi0 "${DISK_GB}G"
  qm set "$VMID" --ide2 "$STORAGE:cloudinit" --boot order=scsi0 \
    --ipconfig0 "$IPCONFIG" --cicustom "user=$SNIPPET_STORAGE:snippets/budget-$VMID.yml"
  rm -rf "$IMAGE_DIR"
  qm start "$VMID"
}

finish() {
  cat <<EOF

VM $VMID is starting. The first boot installs everything and takes about 5 to 10 minutes.

 - Find its address in the Proxmox web page (VM > Summary), once the guest agent reports it.
 - Watch progress:  ssh budgetadmin@<address> sudo tail -f /var/log/budget-install.log
 - When it prints "Household Budget is installed", follow the steps at the end of that log.
EOF
}

main() {
  check_host
  gather_answers
  confirm
  ensure_snippets
  download_image
  write_cloud_init
  create_vm
  finish
}

main "$@"
