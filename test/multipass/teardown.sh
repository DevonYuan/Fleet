#!/usr/bin/env bash
# Delete the Multipass test VM and its disk.
set -euo pipefail

VM_NAME="${FLEET_VM_NAME:-fleet-ubuntu}"

if ! multipass info "$VM_NAME" >/dev/null 2>&1; then
  echo "VM ${VM_NAME} does not exist."
  exit 0
fi

multipass delete --purge "$VM_NAME"
echo "Deleted ${VM_NAME}."
