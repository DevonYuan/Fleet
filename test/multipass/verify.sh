#!/usr/bin/env bash
# Check that the Multipass test VM is reachable over SSH and has Docker + Compose.
set -euo pipefail

VM_NAME="${FLEET_VM_NAME:-fleet-ubuntu}"
SSH_KEY="${FLEET_TEST_SSH_KEY:-$HOME/.ssh/fleet_multipass_ed25519}"
SSH_USER="${FLEET_TEST_SSH_USER:-fleet}"

IP="$(multipass info "$VM_NAME" --format json | python3 -c '
import json, sys
info = json.load(sys.stdin)["info"]
vm = next(iter(info.values()))
print(vm["ipv4"][0])
')"

echo "Checking ${SSH_USER}@${IP}…"
ssh -i "$SSH_KEY" \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile=/dev/null \
  -o LogLevel=ERROR \
  "${SSH_USER}@${IP}" '
    echo "hostname: $(hostname)"
    echo "arch:     $(uname -m)"
    echo "---"
    docker --version
    docker info --format "Server: {{.ServerVersion}} / Arch: {{.Architecture}} / Containers: {{.Containers}}"
    docker compose version
  '
echo
echo "OK — the VM is ready to pair in Fleet."
