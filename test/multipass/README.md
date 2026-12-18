# Multipass test devices

Runs Ubuntu VMs on the Mac with Multipass so Phases 1–7 can be tested locally
without second physical computers. The VMs are the "remote" Linux hosts: Fleet
connects to them over SSH exactly as it would to real devices. Phase 4 uses two
VMs (`fleet-ubuntu` as Swarm manager, `fleet-worker` as Swarm worker); Phases 5–7
use the same two VMs for cross-device workloads, managed resources, policy
enforcement and AI-assisted diagnostics.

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

## Phase 5 verification (workload orchestration)

Prerequisites: both VMs (`fleet-ubuntu`, `fleet-worker`) are paired and
connected, the Swarm cluster from Phase 4 is active, `redis:7-alpine` is present
on both VMs, and an encrypted attachable overlay network named `fleet-demo-net`
exists (create it in **Networks**).

Steps in Fleet:

1. Open **Workloads** and confirm the **Device resources** panel lists both
   devices with CPU/memory/disk capacity, workload reservations (initially 0)
   and container stats.
2. Click **Load example** to fill `demo-app` with two services:
   - `redis` — `redis:7-alpine`, CPU `0.5`, memory `128`, health check
     `redis-cli ping`, stateful with volume `demo-redis-data:/data`, network
     alias `redis`.
   - `api` — `redis:7-alpine`, depends on `redis`, CPU `0.25`, memory `64`,
     command `while true; do redis-cli -h redis ping; sleep 5; done`, network
     alias `api`.
   For the restart-limit test, set `api`’s restart policy to **Never** before
   deploying.
3. Click **Deploy workload**.
   - `redis` is scheduled first, started and must become healthy before `api`
     starts.
   - Because `redis` reserves capacity on the first host, `api` should be
     placed on the other VM (check the service rows and **Why <device>?**
     explanation).
   - Open **Logs** on `api` and confirm repeated `PONG` output, proving
     cross-device service-name resolution over the overlay network.
   - The resource panel should show reservations (`0.5` CPU/`128 MB` and
     `0.25` CPU/`64 MB`) and container CPU/memory stats.
4. Validation checks (the form shows the error; nothing is persisted):
   - Two services depending on each other → dependency cycle rejected.
   - `dependsOn` referencing a missing service → rejected.
   - Duplicate service names → rejected.
   - A service with required architecture `amd64` on these `aarch64` VMs →
     rejected with per-device reasons.
   - A service requesting `100` CPUs → rejected with per-device available
     capacity reasons.
   - Setting **Placement** to a specific device → service starts there and the
     decision says “User-selected placement”.
5. Lifecycle:
   - Click **Stop**: containers stop in reverse dependency order (`api` before
     `redis`).
   - Click **Start**: `redis` starts and becomes healthy before `api` starts.
6. Recovery:
   - Kill `api` on `fleet-worker` (`docker kill fleet-demo-app-api`): the
     orchestrator starts it again on the next reconcile and increments the
     restart count. Repeat until the bound of 3 restarts within 10 minutes is
     reached; the service becomes `failed` with a restart-limit error. Click
     **Reconcile** to reset the budget and repair it.
   - Remove the stateful container `fleet-demo-app-redis` on `fleet-ubuntu`
     (`docker rm -f fleet-demo-app-redis`): the service becomes `missing` and
     Fleet does **not** recreate or move it automatically; the named volume
     `demo-redis-data` remains. Click **Reconcile** to recreate it on its
     pinned host.
   - Stop and restart `fleet-worker` with `multipass stop|start fleet-worker`:
     the UI shows `api` offline while the VM is down, then Fleet reconnects,
     reconciles, starts `api` again and `PONG` resumes.
   - Restart Fleet: `workloads.json` persists the spec, assignments and state,
     and services remain tracked/recovered after restart.
7. Click **Remove**: containers are removed in reverse dependency order while
   the named volume `demo-redis-data` is kept.

Useful inspection commands:

```bash
mssh() { ssh -i ~/.ssh/fleet_multipass_ed25519 -o BatchMode=yes \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null fleet@"$1" "$2"; }
mssh 192.168.252.2 'docker ps -a --format "{{.Names}} {{.Status}}"; docker volume ls'
mssh 192.168.252.3 'docker ps -a --format "{{.Names}} {{.Status}}"; docker logs --tail 5 fleet-demo-app-api'
```

## Phase 6 verification (managed databases and object storage)

Prerequisites: both VMs are paired/connected; the Swarm cluster is active; an
encrypted overlay network such as `fleet-res-net` exists (create it in
**Networks**). Fleet pulls `postgres:17-alpine` automatically when provisioning a
database. MinIO uses `bitnamilegacy/minio:latest`; pre-pull the images if
desired:

```bash
ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
  'docker pull postgres:17-alpine; docker pull bitnamilegacy/minio:latest'
```

### Database allocation and PostgreSQL provisioning

1. Open **Databases**. Verify the form includes resource name, PostgreSQL
   database name, PostgreSQL version (`17`), estimated storage (default 2 GB),
   target device with **Auto (best eligible device)**, CPU/memory limits, overlay
   network/alias, and optional custom administrator/application passwords.
2. Create a resource on a manually selected VM, for example `app-db` on
   `fleet-ubuntu`, with overlay network `fleet-res-net` and alias `db`.
   - Fleet verifies Docker access, architecture, free disk and policies; pulls
     `postgres:17-alpine`, records and pins the deployed image digest, creates
     the named volume `fleet-db-app-db-data`, stores `postgres-password` and
     `app.pgpass` as mode-0600 files under `~/.fleet/secrets/<resource-id>/`
     (directory mode 0700), and starts the container with
     `POSTGRES_PASSWORD_FILE` (no password in container environment).
   - The card shows `running (healthy)`, `PostgreSQL 17`, storage usage,
     connection state (`local tunnel closed`), the restricted application role
     `fleet_app`, the database, a hidden password with **Reveal**/**Copy**, and
     the overlay connection string.
3. Create a second resource with target **Auto** and confirm it is placed on the
   host with the most unreserved capacity (and is rejected when the estimated
   storage exceeds free disk).
4. Local tunnel and authentication:
   - Click **Connect tunnel**; the card shows the tunnel endpoint and local
     connection string (`postgresql://fleet_app:…@127.0.0.1:<port>/…`).
   - Click **Test connection** → `Authenticated connection test succeeded.`
   - Confirm wrong credentials fail and the database is not publicly exposed:
     ```bash
     # wrong application password must fail
     ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
       'docker run --rm --network host -e PGPASSWORD=wrongpass postgres:17-alpine psql -h 127.0.0.1 -p 15432 -U fleet_app -d <database> -tAc "SELECT 1"'
     # loopback-only publication
     ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
       'ss -ltn | grep 15432'
     ```
     The first command must report `password authentication failed`; the second
     must show only `127.0.0.1:15432`.
   - On the VM, confirm the container environment has no plaintext password and
     the secret files are mode 0600:
     ```bash
     ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
       'docker inspect fleet-db-app-db --format "{{json .Config.Env}}{{println}}{{json .Config.Labels}}"; ls -la ~/.fleet/secrets/*/'
     ```
   - Verify the application role is non-superuser and can create tables, while
     its TCP connections require SCRAM:
     ```bash
     ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
       'docker exec fleet-db-app-db psql -U fleet_admin -d <database> -tAc "SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = '\''fleet_app'\''"; docker exec fleet-db-app-db grep -E "^(host|local)[[:space:]]" /var/lib/postgresql/data/pg_hba.conf'
     ```
5. SQL console and persistence:
   - Open **SQL console**, run `CREATE TABLE items (id serial primary key, name text); INSERT INTO items (name) VALUES ('alpha');`
     then `SELECT name FROM items;` → returns `alpha`. The console uses the
     restricted application role, a 30-second statement timeout and bounded
     output.
   - Click **Stop** / **Start** and verify the row remains.
   - Click **Remove instance (keep data)**; the card shows `container removed`
     and the volume remains. Click **Recreate**; after healthy, `SELECT` still
     returns `alpha`.
   - Click **Recreate** directly and verify persistence through container
     recreation, then restart Fleet and the VM: Fleet reconnects, shows the
     resource as `running (healthy)`, and reopens the tunnel if it was enabled.
   - Verify retries do not duplicate resources or volumes: creating a resource
     with an existing name fails, and a failed provision cleans up its container,
     volume and secret directory.
6. Application-container connectivity:
   - Connect an application container on a different host using the overlay
     alias `db`:
     ```bash
     ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
       'docker run --rm --network fleet-res-net -e PGPASSWORD=<app password> postgres:17-alpine psql -h db -U fleet_app -d <database> -tAc "SELECT name FROM items"'
     ```
     It must return `alpha`; wrong passwords must fail. Repeat from
     `fleet-worker` to confirm cross-device communication when the database is
     on `fleet-ubuntu` (and vice versa).
7. Logs/connection details:
   - Click **Logs** and **Refresh logs** to view container output; confirm no
     passwords or connection URIs are printed by Fleet.
   - Click **Disconnect tunnel**; local connection details disappear while the
     overlay alias continues to work.
8. Deletion semantics:
   - Click **Delete data** and type a wrong name: rejected inline.
   - Type the exact resource name and confirm: the container, persistent volume
     and secret directory are removed. Verify `docker ps -a`, `docker volume ls`
     and `~/.fleet/secrets` no longer show the resource.

### Logical backups and verified restore

1. With a database running and a table containing rows (`items` from above):
   - Open **Backups** on the database card and click **Create backup**.
   - Confirm the new entry shows `Verified`, a size, SHA-256 prefix and object
     count. Fleet ran `pg_dump --format=custom` inside the container, stored the
     dump locally under Fleet's application data (`backups/<resource-id>/` with
     mode 0600), and verified recovery by restoring it with `pg_restore` into a
     disposable database (`fleet_verify_<random>`), comparing object counts and
     dropping the disposable database afterward.
   - On the VM, confirm no temporary dump or verification database remains:
     ```bash
     ssh -i ~/.ssh/fleet_multipass_ed25519 fleet@192.168.252.2 \
       'ls -la ~/.fleet/backups/*/ 2>/dev/null || true; docker exec fleet-db-app-db psql -U fleet_admin -d postgres -tAc "SELECT datname FROM pg_database WHERE datname LIKE '\''fleet_verify_%'\''"'
     ```
     The verification query must return no rows.
2. Modify the database after the backup (for example insert a second row), then
   restore:
   - Click **Restore** on the backup, type a wrong resource name → rejected
     inline with `Type “…” exactly to confirm the restore.`
   - Type the exact resource name and click **Restore backup**.
   - Confirm a new `pre-restore safety` backup appears in the list, the selected
     backup shows `restored …`, the current database contains only the original
     rows, and the SQL console still works with the restricted `fleet_app` role.
   - Restore the `pre-restore safety` backup and confirm the later row returns,
     proving the safety backup is usable.
3. Integrity and deletion:
   - Corrupt a local backup file on the Mac (for example flip a byte in
     `~/Library/Application Support/Fleet/backups/<resource-id>/<backup-id>.dump`)
     and click **Verify**: it must fail with
     `The local backup file checksum does not match the recorded checksum.`
     and show `Unverified`; **Restore** must be disabled/refused.
   - Click **Delete backup** and confirm: the file and manifest entry are removed
     and the `Backups (N)` count decreases.
   - Click **Delete data** for the database: in addition to the container, volume
     and secrets, Fleet removes the local `backups/<resource-id>/` directory.

### Browser, roles, MySQL and cross-device restore

1. **Database browser** (PostgreSQL and MySQL):
   - Open **Databases**, create a resource with engine `PostgreSQL` or `MySQL`
     (official `postgres:17-alpine` / `mysql:8.4`), and create a table with a row
     in the SQL console.
   - Open **Browser**: the table appears with schema/name/type. Click it; the
     preview shows columns and up to 50 rows (with a `first 50` marker when
     truncated).
2. **Role management**:
   - Open **Roles**: `fleet_admin`/`fleet_app` (PostgreSQL) and
     `root`/`fleet_app` (MySQL) are marked `Fleet-managed` and cannot be edited
     or deleted here.
   - Create a role/user with a password (PostgreSQL also supports login,
     createdb, createrole and superuser flags; MySQL grants database-level
     privileges). Set a new password, verify login credentials as needed, then
     delete the role and confirm it disappears.
3. **MySQL provider**:
   - Provision `s8-mysql` with engine `MySQL`, database `mydb`, version 8.4 on
     automatic placement. Confirm the card shows `MySQL 8.4`, `running
     (healthy)`, application user `fleet_app`, loopback-only publication and
     `mysql://…` connection strings after **Connect tunnel**.
   - Run SQL, **Test connection**, stop/start/recreate, create a backup,
     verify/restore it (pre-restore safety backup), and delete resources.
   - Confirm `docker inspect` shows no plaintext passwords in the container
     environment and the MySQL secret files are mode 0600 under
     `~/.fleet/secrets/<resource-id>/`.
4. **Cross-device restore / explicit migration**:
   - Create a verified backup on a database placed on `fleet-ubuntu`.
   - In **Backups**, click **Restore to device…**, select `fleet-worker`, enter a
     new resource name, type the exact source resource name to confirm, and
     click **Create restored resource**.
   - Confirm the new resource is created `running (healthy)` on the worker, its
     SQL console returns the source rows, and the source resource is unchanged.
   - Both PostgreSQL and MySQL transfers work; clean up the source and restored
     resources afterward.

### Object storage (SeaweedFS bucket allocation)

1. Open **Storage**:
   - Enter a storage name such as `app-storage`, bucket name `fleet-media`,
     estimated capacity `2` GB, and leave **Target device** on **Auto** (or
     select `fleet-ubuntu`). Optionally choose the project overlay network
     with alias `storage`.
   - Wait for `running (healthy)`. Confirm the card shows bucket `fleet-media`,
     region `us-east-1`, application access key, secret key hidden until
     **Reveal**, local S3 endpoint (`http://localhost:<tunnel>`), loopback port
     in `18333–18433`, and optional project-network endpoint
     `http://storage:8333`.
   - On the VM verify `fleet-s3-<slug>`, `fleet-s3-<slug>-gw` and
     `fleet-s3-<slug>-proxy` are running; the core and gateway are only on
     `fleet-s3-<slug>-net`, the proxy has the project alias and the only
     published port is `127.0.0.1:<port>->8333`. Credentials live in mode 0600
     `~/.fleet/secrets/<resource-id>/s3.json`; container environment and args
     contain no keys, and the UI never receives the admin key.
2. Browse files:
   - Click **Browse files**, upload a file under key `docs/hello.txt` (drag and
     drop or file picker), confirm progress completes, then **Inspect**,
     **Download** and verify the downloaded content (SHA-256) and permissions.
   - Open the `docs/` prefix, navigate the breadcrumb back to the bucket, and
     confirm pagination with more than 100 objects (Next/Previous).
   - Start a large upload and **Cancel upload**; confirm the object is absent
     and `~/Library/Application Support/Fleet/tmp-uploads` is empty. Start a
     large download and **Cancel download**; confirm no `.part` or final file
     remains in Downloads.
3. Authentication and endpoint isolation:
   - Using the Mac endpoint and application credentials, confirm signed
     list/put/get/head/delete works, while unauthenticated calls (no or wrong
     keys), unauthorized bucket operations and app credential bucket creation
     fail.
   - Confirm from the Mac that VM ports `18333`, `8333`, `9333`, `8888`,
     `9340` and `12535` are closed, and `ss -ltn` on the VM shows only the
     proxy port on `127.0.0.1`.
4. Connect an application container on the other VM (project overlay network):

```bash
docker run -d --name storage-backend --network fleet-storage-net \
  --network-alias backend --entrypoint sh chrislusf/seaweedfs:4.58 -c 'sleep 600'
docker exec storage-backend sh -c '\
  curl --aws-sigv4 "aws:amz:us-east-1:s3" --user <accessKey>:<secretKey> \
  -X PUT --data "from worker" -H "Content-Type: text/plain" \
  http://storage:8333/fleet-media/from-worker.txt && \
  curl --aws-sigv4 "aws:amz:us-east-1:s3" --user <accessKey>:<secretKey> \
  http://storage:8333/fleet-media/from-worker.txt'
```

The upload, list and download should work through `storage:8333`; `storage:18333`
and the gateway/core hostnames must be unreachable from the project network.
5. Lifecycle, safeguards and failures:
   - **Recreate**, **Stop**, **Start** and **Remove instance (keep data)** then
     **Recreate**: objects survive every path; `Remove instance` removes
     containers and backend network but keeps the volume.
   - Try **Delete empty bucket** on a non-empty bucket: it is refused. Delete
     the object, then delete the bucket using typed confirmation; recreate it
     with **Create bucket**.
   - **Delete data & resource** rejects a wrong typed name; the exact name
     removes containers, volume, backend network, secret files and the record.
   - Edge paths: capacity above free disk is rejected before provisioning; an
     occupied loopback port is skipped; filling `18333–18433` fails with a
     clear error and no leftovers; blocking Docker Hub fails the pull cleanly;
     stopping `fleet-worker` marks its allocation `offline` and reconnecting
     recovers it; restarting Fleet and a VM reopens tunnels and preserves
     objects.
   - Clean up test containers, resources, the overlay network and downloaded
     test files.

## Phase 7 verification (policies and optional local AI)

Prerequisites: both VMs are paired/connected, and `redis:7-alpine` is available
on `fleet-ubuntu`. All policy and diagnosis steps work with AI disabled; only
the drafting and diagnosis sections need an AI runtime.

### Policies (AI disabled)

1. Open **Settings**. Confirm **Local AI** shows **Disabled** and **Translate with
   AI** is disabled.
2. Under **Policies**, create a `reserve-resources` policy on `fleet-worker`
   (for example 512 MB memory), a `prefer-device` policy preferring
   `fleet-ubuntu` for workloads, and a `restart-limit` policy (for example 3
   restarts / 5 minutes fleet-wide). Confirm each row shows its summary and an
   effect badge (`constraint` or `preference`).
3. Validation and conflicts:
   - A policy name starting with a space or containing `!` is rejected.
   - A device filter with no device selected is rejected.
   - Create an allow-only policy for `fleet-ubuntu` on workloads, then try a deny
     policy for `fleet-ubuntu` on workloads: it must fail with a
     `Policy conflict: …` message and no policy is added.
   - Disable the allow-only policy, create the deny policy, then try to
     re-enable the allow-only policy: enabling is rejected with the same
     conflict explanation.
4. Workload enforcement (Workloads view, using `redis:7-alpine`):
   - With the prefer-device policy active, deploy a workload without placement;
     the chosen service row and **Why …?** explanation must include
     `Preferred by policy “…” (+0.25).` and place it on `fleet-ubuntu`.
   - Create a reserve policy leaving only 150 MB unreserved on `fleet-worker`,
     then deploy a service pinned to `fleet-worker` needing 500 MB. Deployment
     fails with `Only 150 MB of memory is unreserved; … Policy “…” reserves … MB
     memory.`
   - Deny `fleet-worker` for workloads and deploy a service pinned to it:
     placement fails with `Prohibited by policy: Denied by policy “…”.` Trying to
     also deny `fleet-ubuntu` is rejected with `… leave no device eligible for
     workloads`.
   - Delete the intermediate device-filter/reserve policies.
5. Restart limits: create a fleet `restart-limit` policy with max restarts `0`
   and window `5`, plus a device-scoped policy on `fleet-ubuntu` with max
   restarts `2` / window `7`. Deploy a `redis:7-alpine` workload with restart
   policy **Never**, then stop its container externally:
   `ssh … 'docker stop fleet-<workload>-<service>'`. Within ~15 seconds the
   reconciler marks the service failed with `Restart limit reached for “<service>”
   (0 attempts within 7 minutes). Policy: “<fleet policy>”, “<device policy>”.
   Use Start or Reconcile manually.` and the container stays `exited`.
6. Database/storage policy: create a device-filter deny policy for
   `fleet-ubuntu` on `databases`, then try **Create PostgreSQL database** on
   `fleet-ubuntu`. Creation is rejected with `The selected device is prohibited
   by policy: Denied by policy “…”.` (Storage behaves the same when the filter
   applies to storage.)
7. Cleanup: delete the test policies and workloads.

### Optional local AI

Start an Ollama-compatible runtime on the Mac, for example:

```bash
ollama serve
ollama pull qwen2.5:1.5b
```

(Any runtime exposing `GET /api/tags` and `POST /api/chat` works. During
automated verification a small Node mock server emulating those endpoints was
used; endpoint URL validation, model detection, translation flows and diagnosis
validation behave identically.)

1. In **Settings → Local AI**, keep the default endpoint
   `http://127.0.0.1:11434`, tick **Enable local AI assistance** and click
   **Save AI settings** without a model: rejected with `Choose or enter a model
   before enabling local AI assistance.`
2. Click **Detect models** → `Found N models: …` and the first model is
   selected; choose another from the detected list if desired. Click **Test
   connection** → `Connected to “<model>” at http://127.0.0.1:11434 (<n> ms).
   Structured output validated.` Save to enable.
3. Policy drafting: type a request such as `Keep at least 256 MB free on
   fleet-worker` and click **Translate with AI**. A draft card appears marked
   `Draft policy (not saved yet)` with a summary; no policy is added until you
   click **Save draft policy**. An ambiguous request (`Make things faster`)
   should show clarification questions instead. A draft conflicting with an
   existing policy shows `This draft conflicts with existing policies: …` and
   disables Save.
4. Diagnosis: open **Workloads**, click **Diagnose** on a running service. The
   card shows `AI recommendation (not applied)` with severity, diagnosis,
   evidence, suggested action (with resize parameters when applicable),
   confidence and `Recommendation only — Fleet did not apply any action.` No
   container state changes until you use the normal workload actions.
5. Redaction check: deploy a service whose command logs a fake secret and exits,
   for example `sh -c 'echo "password=hunter2 Authorization: Bearer
   tok_abc123"; exec sleep 900'`. `docker logs` on the VM still shows the
   original text, while the diagnosis request recorded by a mock runtime shows
   `password=[REDACTED] Authorization: Bearer [REDACTED]` and only the last lines
   of logs.
6. Disable local AI again in settings; confirm **Diagnose** then reports `Local
   AI assistance is disabled. Enable it in Settings before using AI features.`
7. Review **Activity history** in Settings: policy creates/updates/deletes,
   policy-blocked deployments and provisioning, AI settings changes, generated
   drafts and diagnosis recommendations are listed newest first.

## Teardown

```bash
./test/multipass/teardown.sh
```

Deletes the VM and its disk. Remove `~/.ssh/fleet_multipass_ed25519*` if you no
longer need the key.
