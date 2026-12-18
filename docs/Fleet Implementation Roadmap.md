# Fleet — Implementation Roadmap

## Scope and current progress

Fleet is a free, open-source, account-free personal cloud platform for provisioning Docker containers, databases, and object storage on the user's existing computers. The immediate objective is a functional distributed container management platform; user-defined policies and local AI build on top of the core functionality as optional, reviewable layers.

As of December 18, 2026, Phases 1–7 are implemented: Fleet keeps persistent SSH sessions, detects Docker/Compose availability with setup guidance, provisions and manages containers through the Docker CLI over SSH, and opens localhost SSH tunnels for loopback-published ports. New containers without explicit port mappings automatically publish their first exposed TCP port on the remote loopback interface, and existing containers without a published TCP port can be recreated with a loopback-published port from the Containers view. Docker images available to the primary computer’s Docker daemon can be listed and streamed to a connected device over SSH, then run from the Containers view. Compose projects can be imported as YAML or as a folder, uploaded over SFTP to the device, deployed and managed with `docker compose`, with per-service status and logs; services communicate by name on the project’s Compose network. Phase 4 adds an experimental cross-device networking layer: the Networks view initializes a Docker Swarm manager, issues worker join tokens and joins devices after explicit confirmation, creates encrypted attachable overlay networks, and containers can be attached to those networks with aliases from the Containers view. Phase 5 adds workload orchestration: the Workloads view defines multi-service workloads with dependency graphs and health checks, monitors device CPU/memory/disk usage and container stats, schedules services deterministically across compatible connected devices with explanations, reserves capacity, labels containers with stable workload/service identities, and reconciles desired state with bounded restarts and stateless recovery while keeping stateful services pinned to their host. Phase 6 adds managed databases and object storage: the Databases view provisions PostgreSQL with generated credentials, persistent volumes, connection strings and a SQL console; the Storage view provisions S3-compatible MinIO storage with generated credentials, endpoint details and a built-in S3 API client for bucket and object operations; both pin resources to their host, preserve data when recreating containers, and require typed-name authorization before deleting persistent data or buckets. Phase 7 adds custom policies and optional local AI: the Settings view defines structured constraints and preferences (resource reservations, device allow/deny filters, preferred devices and restart limits) with conflict detection and explanations, enforces them in workload scheduling, restart handling and resource provisioning, records a shared activity trail, and provides disabled-by-default local AI settings (Ollama-compatible) for plain-English policy drafts that require explicit approval and recommendation-only workload diagnoses over redacted, minimized telemetry. Phases 1–7 were verified locally against Multipass Ubuntu VMs acting as remote devices, including cross-device workloads, managed PostgreSQL and MinIO resources, application containers connecting to both over an overlay network, policy enforcement, AI draft approval and recommendation-only diagnosis with a mock Ollama-compatible runtime; verification against physical devices remains pending.

## Roadmap overview

| Phase | Milestone | Status |
| --- | --- | --- |
| 1 | Device management and SSH | Implemented; verified on Multipass VM |
| 2 | Remote Docker management | Implemented; verified on Multipass VM |
| 3 | Single-host container networking | Implemented; verified on Multipass VM |
| 4 | Cross-device container networking | Implemented (experimental); verified on two local Multipass VMs |
| 5 | Workload orchestration | Implemented; verified on two local Multipass VMs |
| 6 | Managed databases and object storage | Implemented; verified on two local Multipass VMs |
| 7 | Custom policies and local AI | Implemented; verified on two local Multipass VMs with a mock Ollama-compatible runtime |

## Phase 1 — Finalize device management

- [x] Establish SSH connections between devices.
- [x] Persist paired devices (hostname, last known IP, username, port, and verified host key).
- [x] Automatically reconnect to previously paired devices.
- [x] Detect offline or unreachable devices.
- [x] Securely manage SSH keys and credentials.
- [x] Execute remote commands asynchronously and retrieve their output, exit codes, and errors.
- [x] Retrieve CPU, RAM, disk space, architecture, and operating system information.

**Completion criteria:** After closing or restarting Fleet, previously paired devices can be reconnected to without manual pairing, provided that they are reachable and authentication remains valid.

## Phase 2 — Remote Docker management

**Goal:** Allow users to provision and manage individual Docker containers on compatible connected devices.

### 2.1. Docker dependency management

When a device connects, check whether Docker and Compose are available:

```bash
docker --version
docker info
docker compose version
```

Distinguish between Docker not being installed, the daemon being unavailable, and the SSH user lacking Docker permissions. Offer authorized installation or clear setup instructions for supported Linux hosts. Do not expose the Docker daemon publicly or silently grant elevated privileges.

### 2.2. Docker management layer

Implement a reusable C++ interface that uses the existing SSH connection to invoke Docker CLI operations. For example:

```cpp
class DockerManager {
public:
    bool isDockerAvailable(DeviceId device);
    ContainerId createContainer(DeviceId device, ContainerConfig config);
    void startContainer(DeviceId device, ContainerId id);
    void stopContainer(DeviceId device, ContainerId id);
    void removeContainer(DeviceId device, ContainerId id);
    ContainerList listContainers(DeviceId device);
    std::string getLogs(DeviceId device, ContainerId id);
    ContainerStats getStats(DeviceId device, ContainerId id);
};
```

These methods illustrate the intended interface, not production-ready code. Validate user-supplied configuration, avoid shell injection, and collect structured output when possible. Direct Docker Engine API integration or SSH-based Docker contexts can be evaluated later.

Reference: [Protect access to the Docker daemon](https://docs.docker.com/engine/security/protect-access/).

### 2.3. Container provisioning UI

Support:

- Docker image and container name.
- Target device.
- CPU and memory limits.
- Environment variables.
- Port mappings.
- Persistent volumes.
- Start, stop, restart, inspect, remove, logs, and resource monitoring.

**First test:** Launch Nginx remotely from Fleet. Publish its port on the remote host's loopback interface and create an SSH tunnel so the website is accessible at a localhost URL on the primary computer. Closing Fleet should not delete or stop containers merely because their management connection closed.

## Phase 3 — Connect containers on the same device

**Goal:** Allow related containers to communicate using Docker networking.

### 3.1. Docker networking

Experiment with a user-defined bridge network:

```bash
docker network create fleet-demo

docker run -d \
  --name redis \
  --network fleet-demo \
  redis:7-alpine

docker run --rm \
  --network fleet-demo \
  redis:7-alpine \
  redis-cli -h redis ping
```

Expected output:

```text
PONG
```

The second container uses the name `redis`, not an IP address. Docker handles name resolution on the shared network.

### 3.2. Introduce projects

A **Project** represents a collection of services belonging to the same application.

Example:

```text
E-commerce Website
├── Frontend
├── Backend
├── PostgreSQL
└── Object storage
```

### 3.3. Integrate Docker Compose

Support importing Compose files, transferring relevant project files securely, and deploying projects on a selected host. Reuse Compose for network creation, service discovery, persistent volumes, dependency ordering, and startup readiness using health checks. Applications must still handle lost connections and retry appropriately.

Do not reinvent Docker Compose.

References: [Networking in Compose](https://docs.docker.com/compose/how-tos/networking/) and [Control startup and shutdown order](https://docs.docker.com/compose/how-tos/startup-order/).

**Completion criteria:** Deploy a multi-container project on one Linux host and verify that its services communicate using service names.

**Status:** Implemented and verified on an Ubuntu Multipass VM. Fleet imports a Compose file or project folder, validates and uploads files over SFTP to `~/.fleet/projects/<id>`, and runs `docker compose` for deploy, up, stop, restart, down, status, logs, and removal. The `test/multipass/compose-demo` fixture deploys Redis plus a dependent `pinger` service; its logs show `redis says: PONG`, confirming health-check ordering and service-name resolution on the project network.

## Phase 4 — Connect containers across physical devices

**Goal:** Allow services belonging to the same project to run on different computers.

```text
             MacBook (Fleet controller)
                /                 \
              SSH                 SSH
              /                     \
    Dell laptop                 Desktop PC
    [Backend]                   [PostgreSQL]
          \_________________________/
           Private cross-device network
```

Docker bridge networks are local to a single host; cross-host networking needs another mechanism.

| Technology | Relative complexity | Purpose |
| --- | --- | --- |
| SSH tunnels | Medium | Connect specific service endpoints |
| Docker Swarm | Medium | Multi-host overlay networking and orchestration |
| WireGuard | Medium–high | Private network connectivity between hosts |
| Kubernetes | High | Comprehensive container orchestration |
| Custom networking | Very high | Maximum implementation control |

**Recommended initial experiment:** Docker Swarm's attachable overlay networks. These allow standalone containers deployed on different Swarm hosts to communicate over a common network while Fleet retains control over placement. Evaluate Swarm services too, before implementing scheduling features that Swarm already provides.

- Use authorized Linux host devices on the same LAN.
- Choose a reachable, preferably always-on manager and stable node addresses.
- Obtain explicit approval before changing Swarm membership or firewall settings.
- Test service name resolution across two hosts.
- Consider encrypted overlay traffic; do not publish database ports to the public internet.
- Test network interruptions, shutdowns, restarts, and manager availability.

Swarm does not solve NAT traversal or reliable cross-internet access by itself. It is an experiment, not a permanent architectural commitment.

**Implementation (experimental):** The **Networks** view exposes Swarm membership and overlay networks. Initializing a manager, joining a worker, leaving the Swarm, removing a node entry, and creating or removing overlay networks each require an explicit in-app confirmation; Fleet never edits firewall settings. Encrypted, attachable overlay networks default to encrypted traffic. The **Containers** view can attach a new standalone container to an overlay network with an optional alias, and recreated containers keep their network attachment and aliases. Standalone containers on different Swarm hosts resolve each other by container name or alias and communicate over the overlay network.

Reference: [Docker overlay network driver](https://docs.docker.com/engine/network/drivers/overlay/).

**Completion criteria:** A backend container on one Linux machine communicates with a database or other service on another machine over a private network.

## Phase 5 — Implement workload orchestration

**Goal:** Determine where workloads run, manage their dependencies, and maintain their desired state.

### 5.1. Resource monitoring

Collect available CPU, memory, disk space, processor architecture, connectivity, and existing container resource usage from connected hosts.

### 5.2. Workload scheduling

Start with a deterministic algorithm:

1. Exclude offline hosts.
2. Exclude incompatible hosts.
3. Exclude hosts with insufficient capacity.
4. Rank eligible devices.
5. Reserve the required capacity and deploy.
6. Verify the outcome and release reservations if deployment fails.

Allow user-selected placement and explain why a device was chosen. Avoid treating CPU and memory limits as guaranteed dedicated capacity.

### 5.3. Dependency management

Represent service relationships as a dependency graph:

```text
                Frontend
                    |
                 Backend
                /       \
         PostgreSQL    Object storage
```

Arrows or lines point from each dependent service to its dependencies. Use topological sorting for startup order and health checks for readiness. Reject dependency cycles rather than guessing a deployment order.

### 5.4. Lifecycle management

- Monitor container health.
- Implement bounded restart and recovery procedures.
- Start and stop services in appropriate dependency order.
- Reconcile the desired project configuration with actual Docker state after reconnecting.
- Avoid duplicate containers when retries occur; label Fleet-managed resources with stable IDs.
- Redeploy stateless workloads only when it is safe to do so.
- Persist project specifications, host assignments, and deployment state locally.

Do not implement automatic migration or failover of stateful resources yet. Persistent volumes are host-local unless explicitly designed otherwise, and they are not backups.

**Implementation:** The **Workloads** view defines services with image, resource limits, environment, ports, volumes, dependencies, health checks, overlay network attachment/alias, restart policy, optional user-selected placement and architecture requirement. A deterministic scheduler excludes offline, incompatible and insufficiently sized hosts, ranks eligible devices by unreserved CPU and memory, reserves capacity, and records the explanation for each decision; reservations are best-effort bookkeeping and not guaranteed isolation. Dependency graphs are topologically sorted and cycles are rejected; dependent services start only after their dependencies pass health checks. Containers use deterministic names and `fleet.workload`/`fleet.service` labels. A background reconciliation loop monitors health, restarts failed services up to three times within ten minutes, recreates missing stateless services on eligible hosts, keeps stateful services pinned to their host without automatic failover (manual Reconcile can recreate them on the pinned host), and persists specifications, assignments and deployment state in `workloads.json`. Resource monitoring lists device capacity, workload reservations and running container statistics.

**Completion criteria:** Deploy workloads across devices, observe their state, reconnect successfully after interruptions, and recover from simple stateless failures.

## Phase 6 — Managed databases and object storage

Reuse the container infrastructure to provide higher-level provisioning interfaces.

| Resource | Initial technology | Fleet provides |
| --- | --- | --- |
| Compute | Docker | Container provisioning and lifecycle management |
| Database | PostgreSQL | Database setup, persistent volumes, credentials, connection strings and SQL access |
| Object storage | S3-compatible server | Bucket creation, credentials, object upload/download, and API access |

Pin stateful resources to their host by default. Preserve data when recreating services. Require explicit authorization before deleting persistent data and implement backups separately.

**Implementation:** The **Databases** view provisions PostgreSQL (`postgres:16-alpine`) on a selected connected device with generated credentials, a persistent volume, a health check, environment/resource limits and a loopback-only port exposed through an SSH tunnel. Credentials are encrypted at rest with Electron `safeStorage`; the view shows username, database, password, a local connection string through the tunnel and an overlay alias connection string, plus a SQL console that runs statements through `psql` inside the container. The **Storage** view provisions a SeaweedFS allocation (`chrislusf/seaweedfs:4.58`, pinned image digest) with one default bucket and bucket-scoped application credentials stored in mode 0600 files on the host. A dedicated backend network isolates the SeaweedFS core and S3 gateway, while a pinned nginx stream proxy exposes only the authenticated S3 API on a loopback SSH tunnel and the optional project overlay network. Fleet includes a SigV4 S3 client in the main process that verifies provisioning, enforces one bucket per allocation, streams chunked uploads, and streams downloads with progress/cancellation; the browser supports prefixes, pagination, inspection, object delete and empty-bucket deletion. Both resource kinds are pinned to their host, survive container `Recreate` with data preserved in named volumes, and require typing the exact resource name in an in-app confirmation before deleting the container and persistent volume; bucket deletion likewise requires typing the bucket name, and object deletion requires confirmation. Named backups remain out of scope.

**Completion criteria:** Provision a database and bucket, connect an application to both, and verify that data survives service recreation.

## Phase 7 — Custom policies and local AI

Introduce structured user policies and optional local AI assistance without weakening the deterministic core.

- Enforce mandatory constraints before preferences; never let a preference override a constraint.
- Detect and explain conflicting policies before they are applied.
- Keep all core features fully functional without AI.
- AI may draft structured policies for review and recommend actions for ambiguous failures; it must never execute commands, start containers, read credentials, or modify infrastructure directly.
- Require explicit user approval before applying AI-generated changes.
- Store and present automation history transparently.

**Implementation:** Policies live in the **Settings** view (persisted in `policies.json`). Four policy types are supported: `reserve-resources` (device-scoped constraint reserving memory and optionally CPU on a device), `device-filter` (fleet-scoped constraint that allows only, or denies, selected devices for `all`, `workloads`, `databases` or `storage`), `prefer-device` (fleet-scoped preference adding a ranking bonus, default `0.25`, when the scheduler ranks eligible hosts) and `restart-limit` (fleet- or device-scoped constraint setting max automatic restarts and window minutes). Policies are validated (name pattern, ranges, paired device IDs); enabled conflicting policies — a device both allowed and denied for the same target, device policies that leave no eligible device, or reserves exceeding reported device capacity — are rejected when introduced and reported by `getPoliciesOverview`. Constraints run before preferences: the workload scheduler blocks prohibited devices (`Prohibited by policy: …`), subtracts policy reserves from available capacity and explains shortages and reservations in decision reasons, and adds preference notes to the chosen candidate; there is no HTTP API for bypassing them and conflicts block scheduling entirely. Restart handling uses the effective limit aggregated across enabled applicable policies (minimum max restarts, maximum window, defaults 3 restarts per 10 minutes when none apply); `maxRestarts: 0` blocks automatic restarts. Database and storage provisioning also checks policy reservations and prohibitions. AI settings are disabled by default and stored in `ai-config.json`; Fleet talks to an Ollama-compatible runtime (`GET /api/tags`, `POST /api/chat` with `stream: false`, `format: 'json'`, `temperature: 0`), validates endpoints (http/https, no credentials), clamps timeouts to 5–120 seconds and never sends credentials. The Settings view can detect models, test the connection and enable the feature with a chosen model. Plain-English policy drafting sends the request plus paired-device metadata to the model, validates the returned payload with the same policy normalizer, resolves device names to IDs, previews conflicts with existing policies and always presents the draft for explicit approval; ambiguous requests return clarification questions, unsupported or invalid responses are rejected, and nothing is saved until the user clicks Save draft policy. Workload diagnosis gathers the service spec/state, device summary and recent container logs, redacts secrets (passwords, tokens, Authorization/Bearer values, credentials in URLs, long hex/base64 strings) and minimizes logs (last 60 lines / 4000 characters) before sending; logs are marked as untrusted data. Recommendations are validated against an allowed action list (`restart`, `resize`, `recreate`, `notify`, `none`) with bounded resize parameters, and are always recommendation-only with `needsApproval: true` — the UI shows the recommendation with evidence and manual workload actions apply changes. AI failures fall back to a clear message and are recorded as warnings. A shared activity trail (`activity.json`, up to 300 entries) records policy changes, policy-blocked deployments/provisioning, AI settings changes, drafts, rejected/failed AI calls and diagnosis recommendations.

**Completion criteria:** Define policies, observe them enforced with explanations, verify conflicts are caught, confirm all features work with AI disabled, and verify AI drafts require approval and diagnoses never execute actions.

## Proposed backend architecture

```text
Fleet
├── DeviceManager
│   ├── Device pairing
│   ├── SSH connections
│   └── Device monitoring
├── DockerManager
│   ├── Images
│   ├── Containers
│   ├── Volumes
│   └── Networks
├── NetworkManager
│   ├── SSH tunnels
│   ├── Cross-device networking
│   └── Service discovery
├── ProjectManager
│   ├── Compose integration
│   ├── Service definitions
│   └── Dependency graphs
├── Orchestrator
│   ├── Scheduler
│   ├── Health monitoring
│   └── Lifecycle management
└── ResourceManager
    ├── Databases
    └── Object storage
```

## Immediate implementation checklist

- [ ] Detect Docker on the Linux laptop.
- [ ] Launch an Nginx container remotely from Fleet.
- [ ] Display running containers and logs.
- [ ] Access the remote website at localhost on the Mac via SSH tunneling.
- [ ] Create two containers that communicate on one host.
- [ ] Deploy an entire Docker Compose project.
- [ ] Connect containers running on two physical computers.

## Deferred scope

After the main workflows are reliable, introduce advanced failover, safe stateful migration, and cross-network connectivity. Kubernetes is not required for the initial implementation. Test the suitability of Swarm before making it a permanent dependency.
