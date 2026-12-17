# Multipass test device

Runs an Ubuntu VM on the Mac with Multipass so Phase 1 and Phase 2 can be tested
locally without a second physical computer. The VM is the "remote" Linux host:
Fleet connects to it over SSH exactly as it would to a real device.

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
4. Prints the VM's IP address (`192.168.64.x`).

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

## Teardown

```bash
./test/multipass/teardown.sh
```

Deletes the VM and its disk. Remove `~/.ssh/fleet_multipass_ed25519*` if you no
longer need the key.
