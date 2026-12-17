#!/usr/bin/env bash
# Provision a local Ubuntu VM with Multipass to use as a Fleet test device.
# Everything runs on the Mac: the VM acts as the "remote" Linux host.
set -euo pipefail

VM_NAME="${FLEET_VM_NAME:-fleet-ubuntu}"
VM_IMAGE="${FLEET_VM_IMAGE:-24.04}"
VM_CPUS="${FLEET_VM_CPUS:-2}"
VM_MEMORY="${FLEET_VM_MEMORY:-2G}"
VM_DISK="${FLEET_VM_DISK:-10G}"
SSH_KEY="${FLEET_TEST_SSH_KEY:-$HOME/.ssh/fleet_multipass_ed25519}"
SSH_USER="${FLEET_TEST_SSH_USER:-fleet}"

if ! command -v multipass >/dev/null 2>&1; then
  cat >&2 <<'EOF'
Multipass is not installed.
Install it with Homebrew (asks for your administrator password):

  brew install --cask multipass

Then run this script again.
EOF
  exit 1
fi

if [ ! -f "$SSH_KEY" ]; then
  mkdir -p "$(dirname "$SSH_KEY")"
  ssh-keygen -t ed25519 -N "" -C "fleet-multipass-test" -f "$SSH_KEY"
fi

PUBKEY="$(cat "${SSH_KEY}.pub")"
CLOUD_INIT="$(mktemp -t fleet-cloud-init)"
trap 'rm -f "$CLOUD_INIT"' EXIT

cat > "$CLOUD_INIT" <<EOF
#cloud-config
users:
  - default
  - name: ${SSH_USER}
    gecos: Fleet test user
    shell: /bin/bash
    groups: [sudo]
    ssh_authorized_keys:
      - ${PUBKEY}
ssh_pwauth: false
package_update: true
runcmd:
  - [ sh, -c, "curl -fsSL https://get.docker.com -o /tmp/get-docker.sh" ]
  - [ sh, /tmp/get-docker.sh ]
  - [ usermod, -aG, docker, ${SSH_USER} ]
  - [ systemctl, enable, --now, docker ]
  - [ sh, -c, "docker --version && docker compose version" ]
EOF

if ! multipass info "$VM_NAME" >/dev/null 2>&1; then
  echo "Launching VM ${VM_NAME} (${VM_IMAGE})…"
  multipass launch "$VM_IMAGE" \
    --name "$VM_NAME" \
    --cpus "$VM_CPUS" \
    --memory "$VM_MEMORY" \
    --disk "$VM_DISK" \
    --cloud-init "$CLOUD_INIT"
else
  echo "VM ${VM_NAME} already exists; reusing it."
fi

echo "Waiting for cloud-init (Docker install) to finish…"
multipass exec "$VM_NAME" -- cloud-init status --wait

IP="$(multipass info "$VM_NAME" --format json | python3 -c '
import json, sys
info = json.load(sys.stdin)["info"]
vm = next(iter(info.values()))
print(vm["ipv4"][0])
')"

echo
echo "VM ready:"
echo "  name:        ${VM_NAME}"
echo "  address:     ${IP}"
echo "  username:    ${SSH_USER}"
echo "  private key: ${SSH_KEY}"
echo
echo "Next steps — pair it in Fleet (Add device):"
echo "  1. Hostname: enter ${IP} (Fleet treats an IP as a manual address)."
echo "  2. SSH username: ${SSH_USER}"
echo "  3. Auth method: Private key"
echo "  4. Paste the contents of:"
echo "       cat \"${SSH_KEY}\""
echo "  5. Trust the host fingerprint and finish pairing."
echo
echo "Verify Docker over SSH from the Mac:"
echo "  ./test/multipass/verify.sh"
echo
echo "Run the Phase 2 smoke test (image transfer + container + tunnel):"
echo "  ./test/multipass/smoke.sh"
