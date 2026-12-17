# Multipass test devices

Runs Ubuntu VMs on the Mac with Multipass so Phase 1–4 can be tested locally
without second physical computers. The VMs are the "remote" Linux hosts: Fleet
connects to them over SSH exactly as it would to real devices. Phase 4 uses two
VMs (`fleet-ubuntu` as Swarm manager, `fleet-worker` as Swarm worker).

## Requirements

- macOS 14 or newer (Apple Silicon supported)
- Homebrew
- Multipass — install once (asks for your admin password):

```bash
brew install --cask multipass
```

## Provision the VM

```bash
./test/multipass/setup.sh
```

The script:

1. Generates a dedicated SSH key at `~/.ssh/fleet_multipass_ed25519` (ed25519,
   no passphrase).
2. Launches an Ubuntu 24.04 VM named `fleet-ubuntu` (2 CPUs, 2 GB RAM, 10 GB disk).
3. Injects the public key for the `fleet` user and installs Docker Engine +
   Docker Compose via cloud-init.
4. Prints the VM's IP address (assigned by Multipass, for example `192.168.252.x`).

Override defaults with `FLEET_VM_NAME`, `FLEET_VM_IMAGE`, `FLEET_VM_CPUS`,
`FLEET_VM_MEMORY`, `FLEET_VM_DISK`, `FLEET_TEST_SSH_KEY`, or
`FLEET_TEST_SSH_USER`.

## Verify the VM

```bash
./test/multipass/verify.sh
```

Confirms SSH works as `fleet` and reports Docker/Compose versions.

## Pair the VM in Fleet

1. Start Fleet with `npm run dev`.
2. Choose **Add device**.
3. In the hostname field, enter the VM IP (`192.168.64.x`); Fleet treats an IP
   as a manual address.
4. On the credentials step:
   - SSH username: `fleet`
   - Auth method: **Private key**
   - Paste the output of `cat ~/.ssh/fleet_multipass_ed25519`
5. Trust the host fingerprint and pair.

## Phase 2 verification checklist

- [ ] Device connects and shows as online.
- [ ] Docker environment check reports Docker and Compose available.
- [ ] **Pick image** lists images from the Mac's Docker daemon
      (build `fleet-test-basic-web` from `test/basic-web` if missing).
- [ ] Image transfer to the VM completes and the image appears remotely.
- [ ] Creating a container from the image publishes the exposed port on the
      VM loopback and opens a local `localhost` tunnel.
- [ ] The web page is reachable at the shown `localhost` URL.
- [ ] Start, stop, restart, logs, and remove work.
- [ ] Closing and reopening Fleet keeps the container running on the VM.

## Optional sanity check without the UI

```bash
./test/multipass/smoke.sh
```

Streams `fleet-test-basic-web:latest` to the VM over SSH, runs it with a
loopback-published port, opens an SSH tunnel from the Mac, and fetches the page.

## Phase 3 verification (Compose projects)

The fixture in `test/multipass/compose-demo` contains:

- `compose.yaml` — a `redis` service (with a health check and a mounted
  `redis/redis.conf`) and a `pinger` service that waits for `redis` to become
  healthy, then loops `redis-cli -h redis ping`.
- `redis/redis.conf` — exercises folder/file upload and bind-mount paths.

Steps in Fleet:

1. Open **Projects**, select `fleet-ubuntu`.
2. Enter a project name, e.g. `compose-demo`.
3. Click **Choose project folder** and select `test/multipass/compose-demo`.
   The form should report `compose.yaml` plus one additional file
   (`redis/redis.conf`).
4. Click **Deploy project**.
5. Verify the service list shows `redis` running/healthy and `pinger` running.
6. Click **Logs** — `pinger` should log `redis says: PONG`, proving the
   containers communicate by service name on the Compose network (not by IP).
7. Exercise **Stop**, **Up**, **Restart**, **Down**, **Logs**, and
   **Remove project**.

Remote state can be inspected with:

```bash
ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
  'find ~/.fleet/projects -maxdepth 4 -type f; docker ps -a'
```

## Phase 4 verification (cross-device networking, experimental)

Provision a second VM to act as the Swarm worker using the same SSH key:

```bash
FLEET_VM_NAME=fleet-worker FLEET_VM_CPUS=2 FLEET_VM_MEMORY=2G FLEET_VM_DISK=10G \
  ./test/multipass/setup.sh
```

Pair both VMs in Fleet. Multipass assigns `192.168.252.2` and `192.168.252.3`
in this setup; confirm the addresses with `multipass list`.

Steps in Fleet:

1. Open **Networks**, select `fleet-ubuntu`.
2. Click **Initialize Swarm as manager** (keep the default advertise address).
3. Wait for the node table to show one leader and copy the worker join token.
4. Switch the device selector to `fleet-worker`, keep the manager address and
   token prefilled, and click **Join Swarm as worker**.
5. Confirm the node table shows both nodes, and that `fleet-worker` is marked
   "this device".
6. Under **Overlay networks**, create an encrypted, attachable network such as
   `fleet-demo-net`.
7. Open **Containers**:
   - On `fleet-ubuntu`, create a container from `redis:7-alpine` (transfer the
     local image if needed), name `redis-node`, choose `fleet-demo-net` as the
     cross-device network, and set the alias to `redis`.
   - On `fleet-worker`, create a container from `redis:7-alpine`, name
     `api-node`, choose `fleet-demo-net`, and set the alias to `api`.
   - Confirm each container card shows `net fleet-demo-net` and gets a
     localhost tunnel.
8. Verify cross-host service-name resolution over SSH:

```bash
ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
  'docker exec redis-node sh -c "getent hosts api; redis-cli -h api ping"'
ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.3 \
  'docker exec api-node sh -c "getent hosts redis; redis-cli -h redis ping"'
```

Both commands should print `PONG` (and a `10.0.1.x` overlay address).

Also exercise:

- **Resilience:** stop and restart one VM at a time with `multipass stop|start`
  and confirm Fleet reconnects, the Swarm node returns to `Ready`, containers
  restart, and `PONG` resumes once the VM is back.
- **Error paths:** removing the overlay network while containers are attached
  should fail with a hint to remove them first; invalid network names are
  rejected.
- **Leave/rejoin:** after removing test containers and the network, use
  **Leave Swarm** on the worker and join it again with a fresh token. Docker
  keeps the old node entry as `Down`; select it in the node list and click
  **Remove node** to clean it up.

Optional headless check of the same cross-host path:

```bash
./test/multipass/swarm-smoke.sh
```

It initializes/joins the two VMs if needed, creates an encrypted attachable
overlay network, runs `redis:7-alpine` containers on opposite hosts, checks DNS
resolution and `redis-cli ping` in both directions, then removes the smoke
containers and network (Swarm membership is left in place).

## Teardown

```bash
./test/multipass/teardown.sh
```

Deletes the VM and its disk. Remove `~/.ssh/fleet_multipass_ed25519*` if you no
longer need the key.
