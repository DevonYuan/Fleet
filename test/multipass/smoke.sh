#!/usr/bin/env bash
# Phase 2 smoke test against the Multipass VM, run entirely from the Mac.
# Mirrors what Fleet does: stream a local image over SSH, run it with a
# loopback-published port, and reach it through an SSH tunnel.
set -euo pipefail

VM_NAME="${FLEET_VM_NAME:-fleet-ubuntu}"
SSH_KEY="${FLEET_TEST_SSH_KEY:-$HOME/.ssh/fleet_multipass_ed25519}"
SSH_USER="${FLEET_TEST_SSH_USER:-fleet}"
IMAGE="${FLEET_TEST_IMAGE:-fleet-test-basic-web:latest}"
CONTAINER="fleet-smoke-basic-web"
LOCAL_PORT="${FLEET_SMOKE_LOCAL_PORT:-18080}"
REMOTE_PORT=8080

IP="$(multipass info "$VM_NAME" --format json | python3 -c '
import json, sys
info = json.load(sys.stdin)["info"]
vm = next(iter(info.values()))
print(vm["ipv4"][0])
')"

SSH=(ssh -i "$SSH_KEY"
  -o BatchMode=yes
  -o StrictHostKeyChecking=accept-new
  -o UserKnownHostsFile=/dev/null
  -o LogLevel=ERROR
  "${SSH_USER}@${IP}")

TUNNEL_PID=""
cleanup() {
  if [ -n "$TUNNEL_PID" ]; then
    kill "$TUNNEL_PID" 2>/dev/null || true
    wait "$TUNNEL_PID" 2>/dev/null || true
  fi
  # Remove the container and the loaded image so Fleet's "already present"
  # check does not skip the transfer during UI testing.
  "${SSH[@]}" "docker rm -f ${CONTAINER} >/dev/null 2>&1 || true; docker image rm ${IMAGE} >/dev/null 2>&1 || true" || true
}
trap cleanup EXIT

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "Local image ${IMAGE} not found. Build it first:" >&2
  echo "  docker build -t ${IMAGE} test/basic-web" >&2
  exit 1
fi

echo "1/4 Streaming ${IMAGE} to the VM over SSH…"
docker save "$IMAGE" | "${SSH[@]}" docker load

echo "2/4 Starting container with loopback-published port…"
"${SSH[@]}" "docker rm -f ${CONTAINER} >/dev/null 2>&1 || true; docker run -d --name ${CONTAINER} -p 127.0.0.1:${REMOTE_PORT}:80 ${IMAGE}"

echo "3/4 Opening SSH tunnel 127.0.0.1:${LOCAL_PORT} -> VM 127.0.0.1:${REMOTE_PORT}…"
ssh -i "$SSH_KEY" \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile=/dev/null \
  -o LogLevel=ERROR \
  -N -L "127.0.0.1:${LOCAL_PORT}:127.0.0.1:${REMOTE_PORT}" \
  "${SSH_USER}@${IP}" &
TUNNEL_PID=$!

sleep 1

echo "4/4 Fetching http://127.0.0.1:${LOCAL_PORT}/ through the tunnel…"
if curl -fsS "http://127.0.0.1:${LOCAL_PORT}/" | grep -qi "fleet"; then
  echo "PASS — container reachable through the SSH tunnel."
else
  echo "FAIL — unexpected response from the tunnel." >&2
  curl -sS -i "http://127.0.0.1:${LOCAL_PORT}/" >&2 || true
  exit 1
fi
