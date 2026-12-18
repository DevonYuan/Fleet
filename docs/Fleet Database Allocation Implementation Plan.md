# Fleet — Database Allocation Implementation Plan

## Objective

Allow users to provision, connect to, manage and persist databases on their existing Fleet devices. Reuse the existing SSH, Docker provisioning, networking and workload scheduling code. Do not introduce a new database engine, AI policy system or distributed database implementation.

**Initial scope:** PostgreSQL on Linux hosts, one managed PostgreSQL instance per provisioned database resource. Additional logical databases, engines and replicas can be supported later.

## 1. Database allocation workflow

1. The user navigates to **Databases** and selects **Create Database**.
2. The user specifies a resource name, PostgreSQL database name, supported version, CPU/memory limits, estimated storage requirement and target device (or Auto).
3. Fleet validates inputs and checks the selected host's availability, Docker access, architecture and free disk space. Auto placement reuses the existing scheduler; prefer a stable host for persistent resources.
4. Fleet generates a database administrator credential and a separate, limited application credential, or accepts user-provided credentials securely.
5. Fleet pulls the compatible official PostgreSQL image on the selected device, creates a uniquely named persistent Docker volume, configures private networking and deploys a container.
6. Fleet checks readiness using `pg_isready` and verifies authenticated connectivity with a simple query. Create and grant the application role after initialization.
7. Fleet records resource metadata, shows the database as Ready and provides connection details.

## 2. PostgreSQL provisioning

Reuse DockerManager and ProjectManager. No custom Dockerfile or local image build is necessary for the initial PostgreSQL provider.

Choose one supported major release for the MVP (for example, PostgreSQL 17) and track the actual deployed image digest. Do not silently upgrade major versions.

On the selected device, conceptually:

```bash
docker volume create fleet-postgres-demo-data

docker run -d \
  --name fleet-postgres-demo \
  --label fleet.resource.type=database \
  --label fleet.resource.id=demo \
  --restart unless-stopped \
  --cpus 1 \
  --memory 1g \
  --mount source=fleet-postgres-demo-data,target=/var/lib/postgresql/data \
  --mount type=bind,source=/secure/host/path/postgres-password,target=/run/secrets/postgres-password,readonly \
  -e POSTGRES_DB=demo \
  -e POSTGRES_USER=fleet_admin \
  -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres-password \
  -p 127.0.0.1:15432:5432 \
  postgres:17
```

This is an illustrative command, not a tested installer. Fleet must first provision a protected password file on the **remote host**, choose a free host port, and attach the correct project network if applicable. The administrator created by POSTGRES_USER is privileged; create a separate restricted application role. Do not put passwords in command-line arguments, logs or ordinary app metadata. Keep credentials in the OS credential vault or another secure store. For Swarm services, use supported secrets rather than ordinary environment variables.

The storage location shown is specific to PostgreSQL 17 and earlier; PostgreSQL 18+ official images changed the volume mount point. Maintain version-specific provisioning templates.

Reference: [Official PostgreSQL container image](https://hub.docker.com/_/postgres).

## 3. Networking and connection details

### Access from the primary computer

Bind the database's published port to the target host's loopback interface, then use Fleet's existing SSH tunnel manager.

```text
MacBook:15432 → SSH tunnel → remote host:15432 → PostgreSQL:5432
```

Example tunnel:

```bash
ssh -N -L 127.0.0.1:15432:127.0.0.1:15432 ubuntu@REMOTE_IP
```

Fleet should allocate conflict-free local and remote ports, monitor tunnel status, and recreate tunnels after reconnecting. Show connection details:

- Host: 127.0.0.1
- Port: 15432 (example)
- Database: demo
- Username: application role
- Password: reveal/copy on request
- Connection URI: generated on request with credential percent-encoding

The local endpoint only works when the tunnel is active. Do not expose the database publicly by default. Require current Docker networking security fixes or appropriate host firewall enforcement; older Docker versions have a known localhost-publishing caveat.

### Access from an application container

Attach the database and approved application services to the appropriate existing project network. Give the database a stable network alias such as `db`.

```text
Backend container → db:5432
```

Use Fleet's existing cross-device networking when the backend and database run on different hosts. Application containers must not use the Mac's localhost endpoint. Private network membership and database authentication remain separate controls; use encrypted inter-host transport or PostgreSQL TLS as appropriate.

Reference: [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/).

## 4. Persistent data and allocation state

A database container is replaceable; its persistent data volume is not.

- Store the volume name and owning host in the Fleet database resource record.
- Reuse the same volume when recreating the PostgreSQL container.
- Pin databases to their allocated host. If a device goes offline, show Unreachable; do not create another writable copy automatically.
- Treat estimated storage as an allocation requirement, not a guaranteed Docker volume quota. Monitor actual disk usage and warn when space is low.
- Separate Stop, Remove instance (retain data), and Delete database data actions. The last requires explicit confirmation.
- A Docker restart policy can restart the service after the host reboots. Reconcile actual state when Fleet reconnects.
- Initialization credentials only apply to a new, empty PostgreSQL data directory. Changing config must not silently reset an existing database's password or data.

## 5. Backend architecture

Extend the existing resource layer rather than duplicating the container orchestrator.

```text
DatabaseManager
├── PostgreSQLProvider
│   ├── Provisioning template and version
│   ├── Initialization and application roles
│   ├── Readiness and authenticated health checks
│   └── Backup/restore
├── ConnectionManager (reuse NetworkManager)
├── CredentialStore
└── DatabaseResourceRepository
    ├── Resource ID, name, engine, version
    ├── Device ID, container ID, volume ID
    ├── Network alias, remote port, local port
    ├── Credential reference (no plaintext)
    └── Desired and observed status
```

Expose operations such as createDatabase, startDatabase, stopDatabase, getDatabaseStatus, getConnectionInfo, openTunnel, removeInstance and deleteData. Run long operations asynchronously with progress, cancellation where safe, and useful errors. Persist stable resource IDs/labels so retries and reconnections do not create duplicate instances.

## 6. User interface

### Databases page

Show resource name, database engine/version, assigned device, status, storage usage, and connection state. Use the existing container health/logging components where applicable.

### Database details

- Start, stop and restart.
- Connect/disconnect local tunnel.
- Copy connection details.
- View logs and persistent storage usage.
- Test connection.
- Delete instance separately from delete data.

A built-in SQL editor and table browser are worthwhile after provisioning and connectivity work. Use a PostgreSQL client library, restricted application credentials by default, timeouts, and bounded result sizes. Do not log query data or secrets by default.

## 7. Testing and completion criteria

Use disposable Multipass Ubuntu VMs with existing Fleet connectivity.

- [x] Create a PostgreSQL resource on a manually selected VM.
- [x] Create a resource using automatic host selection.
- [x] Connect from the Mac through a local SSH tunnel with valid credentials.
- [x] Verify wrong credentials fail and the database is not publicly exposed.
- [x] Create a table and insert a test row.
- [x] Connect a backend container to the database using its service alias.
- [x] Test application-to-database communication on different hosts.
- [x] Stop/restart the database and verify the test row remains.
- [x] Recreate the container with its original volume and verify the row remains.
- [x] Restart Fleet and the VM; verify reconnected state and persistence.
- [x] Test occupied ports, insufficient disk, failed pull, and unavailable host.
- [x] Verify retries do not create duplicate databases or volumes.
- [x] Verify deletion distinguishes container removal from permanent data removal.

Verified on the disposable Multipass VMs (`fleet-ubuntu`, `fleet-worker`) on 2026-12-18, including a Mac-side PostgreSQL client through the Fleet SSH tunnel; all test resources, volumes, secrets, networks and backups were removed afterward.

## 8. Follow-up features

- [x] Logical backups with pg_dump and restore to a disposable database using pg_restore. Test recovery before advertising backup reliability. Volumes alone are not backups.
- [x] Built-in SQL editor, database browser and role management (PostgreSQL and MySQL; Fleet-managed roles are protected).
- [x] MySQL provider support (official `mysql:8.4` image, pinned digest, generated root + restricted application credentials, SQL console, browser, roles, and mysqldump/mysql verify/restore backups). Additional engines remain future work.
- [x] Explicit backup/restore between devices: restore a verified backup to a new managed resource on another device without modifying the source database.
- [ ] Replication, high availability, policy automation and AI — intentionally deferred; no automatic failover or automatic stateful migration is implemented, consistent with the design document. Cross-device recovery is explicit via verified backups.

Reference: [PostgreSQL pg_restore](https://www.postgresql.org/docs/current/app-pgrestore.html).

**First milestone:** Fleet creates a PostgreSQL database on a VM, exposes a working localhost connection, and preserves a test row through container recreation. Complete this before expanding the database interface or adding additional engines.
