#!/usr/bin/env bash
# Verify Phase 4 cross-device networking between two Multipass VMs:
# Docker Swarm overlay network with service-name resolution across hosts.
set -euo pipefail

MANAGER_VM="${FLEET_SWARM_MANAGER_VM:-fleet-ubuntu}"
WORKER_VM="${FLEET_SWARM_WORKER_VM:-fleet-worker}"
SSH_KEY="${FLEET_TEST_SSH_KEY:-$HOME/.ssh/fleet_multipass_ed25519}"
SSH_USER="${FLEET_TEST_SSH_USER:-fleet}"
NETWORK="${FLEET_SWARM_TEST_NETWORK:-fleet-smoke-net}"
IMAGE="${FLEET_SWARM_TEST_IMAGE:-redis:7-alpine}"

if ! command -v multipass >/dev/null 2>&1; then
  echo "Multipass is not installed. See test/multipass/README.md." >&2
  exit 1
fi

if [ ! -f "$SSH_KEY" ]; then
  echo "Missing SSH key: $SSH_KEY (run ./test/multipass/setup.sh first)." >&2
  exit 1
fi

vm_ip() {
  multipass info "$1" --format json | python3 -c '
import json, sys
info = json.load(sys.stdin)["info"]
vm = next(iter(info.values()))
print(vm["ipv4"][0])
'
}

for vm in "$MANAGER_VM" "$WORKER_VM"; do
  state="$(multipass info "$vm" --format csv 2>/dev/null | awk -F, 'NR==2 {print $2}')"
  if [ "$state" != "Running" ]; then
    echo "VM $vm is not running. Start it with: multipass start $vm" >&2
    exit 1
  fi
done

MANAGER_IP="$(vm_ip "$MANAGER_VM")"
WORKER_IP="$(vm_ip "$WORKER_VM")"
echo "Manager: $MANAGER_VM ($MANAGER_IP)"
echo "Worker:  $WORKER_VM ($WORKER_IP)"

ssh_run() {
  local ip="$1"
  shift
  ssh -i "$SSH_KEY" \
    -o BatchMode=yes \
    -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR \
    -o ConnectTimeout=10 \
    "${SSH_USER}@${ip}" "$@"
}

manager_swarm_state() {
  ssh_run "$MANAGER_IP" "docker info --format '{{.Swarm.LocalNodeState}}'"
}

worker_swarm_state() {
  ssh_run "$WORKER_IP" "docker info --format '{{.Swarm.LocalNodeState}}'"
}

cleanup() {
  ssh_run "$MANAGER_IP" "docker rm -f smoke-redis >/dev/null 2>&1 || true" || true
  ssh_run "$WORKER_IP" "docker rm -f smoke-api >/dev/null 2>&1 || true" || true
  ssh_run "$MANAGER_IP" "docker network rm $NETWORK >/dev/null 2>&1 || true" || true
}
trap cleanup EXIT

# Form a Swarm if needed.
if [ "$(manager_swarm_state)" != "active" ]; then
  echo "Initializing Swarm on manager…"
  ssh_run "$MANAGER_IP" "docker swarm init --advertise-addr $MANAGER_IP"
fi
if [ "$(worker_swarm_state)" != "active" ]; then
  echo "Joining worker to Swarm…"
  TOKEN="$(ssh_run "$MANAGER_IP" "docker swarm join-token -q worker" | tr -d '[:space:]')"
  ssh_run "$WORKER_IP" \
    "docker swarm join --token $TOKEN --advertise-addr $WORKER_IP $MANAGER_IP:2377"
fi

echo "Ensuring $IMAGE is present on both VMs…"
ssh_run "$MANAGER_IP" "docker image inspect $IMAGE >/dev/null 2>&1 || docker pull $IMAGE >/dev/null"
ssh_run "$WORKER_IP" "docker image inspect $IMAGE >/dev/null 2>&1 || docker pull $IMAGE >/dev/null"

cleanup
ssh_run "$MANAGER_IP" "docker network create --driver overlay --attachable --opt encrypted $NETWORK >/dev/null"

echo "Starting containers on opposite hosts…"
ssh_run "$MANAGER_IP" \
  "docker run -d --name smoke-redis --network $NETWORK --network-alias redis $IMAGE >/dev/null"
ssh_run "$WORKER_IP" \
  "docker run -d --name smoke-api --network $NETWORK --network-alias api $IMAGE >/dev/null"

for _ in $(seq 1 20); do
  ready="$(ssh_run "$MANAGER_IP" "docker exec smoke-redis redis-cli -h api -t 1 ping 2>/dev/null || true")"
  if [ "$ready" = "PONG" ]; then
    break
  fi
  sleep 1
done

FROM_MANAGER="$(ssh_run "$MANAGER_IP" "docker exec smoke-redis sh -c 'getent hosts api && redis-cli -h api ping'")"
FROM_WORKER="$(ssh_run "$WORKER_IP" "docker exec smoke-api sh -c 'getent hosts redis && redis-cli -h redis ping'")"

echo "Manager -> worker:"
echo "$FROM_MANAGER" | sed 's/^/  /'
echo "Worker -> manager:"
echo "$FROM_WORKER" | sed 's/^/  /'

echo "$FROM_MANAGER" | grep -q "10\." || { echo "FAIL: alias 'api' did not resolve from manager" >&2; exit 1; }
echo "$FROM_MANAGER" | grep -q "PONG" || { echo "FAIL: manager could not reach 'api'" >&2; exit 1; }
echo "$FROM_WORKER" | grep -q "10\." || { echo "FAIL: alias 'redis' did not resolve from worker" >&2; exit 1; }
echo "$FROM_WORKER" | grep -q "PONG" || { echo "FAIL: worker could not reach 'redis'" >&2; exit 1; }

echo "PASS: cross-device overlay networking works in both directions."
