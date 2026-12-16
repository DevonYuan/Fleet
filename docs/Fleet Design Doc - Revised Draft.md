# Fleet — Design Document

## Purpose

Fleet is a free, open-source desktop platform for turning existing computers into personal cloud infrastructure. Developers, students and small teams can provision containers, databases and object storage on hardware they already own, without a mandatory account, subscription or cloud AI provider.

Fleet builds on existing infrastructure technology rather than creating a container runtime. Its intended distinction is a simple local-first experience with user-defined infrastructure policies, optionally authored and interpreted by local AI.

## Core features

- **Containers:** Deploy Docker images, Dockerfiles and Compose projects on connected devices. Configure CPU, memory, ports, environment variables, volumes and health checks; inspect logs and manage lifecycle.
- **Databases:** Provision PostgreSQL initially, with persistent volumes, connection details, authenticated access and backup support. Additional database engines can follow.
- **Object storage:** Provision S3-compatible buckets on user-owned disks. Browse, upload and download objects in Fleet and provide applications with authenticated API endpoints.
- **Projects and orchestration:** Group related resources, define dependencies and health checks, connect services using stable names, and schedule resources onto compatible hosts. Start with single-host projects, then extend private service connectivity across devices.

Fleet should select suitable hosts automatically, explain its choices and permit manual overrides that respect strict constraints. A host's resources are not merged into a single physical machine.

## Infrastructure policies and local AI

Policies define allowed behavior for devices, services, projects or the entire fleet. Fleet distinguishes mandatory constraints from preferences, detects conflicts and refuses unsafe or unsatisfiable deployments.

Users can configure policies manually or optionally describe them in natural language. A local model translates intent into a typed policy using supported conditions, metrics and actions. Fleet validates the result, asks about ambiguities, previews it for user approval and stores it for deterministic enforcement. The model is not needed for every scheduling decision.

Example policies:

| User requirement | Implementation |
| --- | --- |
| Keep 8 GB RAM free on my desktop; if I launch a game, suspend the background worker but keep the API running. | Translate into resource reservations, an explicitly configured foreground-application signal, service priorities and permitted pause/resume actions. |
| Keep the database on the NAS; place the API near it unless there is insufficient capacity. Never move the database just to restore the API. | Compile host affinity, capacity checks, a hard placement rule and a documented failure response. |
| If an application fails after deployment, roll back only if the old version is compatible with the current database schema. | Use version history, health checks and trusted migration metadata. Optionally consult AI to interpret unfamiliar logs; block rollback if compatibility cannot be verified. |
| If the thumbnail worker fails, keep serving the main application. Recover it only when safe; do not restart the entire project. | Encode dependency criticality, worker-specific recovery and retry limits. AI may classify unfamiliar symptoms or recommend permitted actions, but cannot override the policy. |

The AI has two roles: policy authoring and on-demand diagnosis of ambiguous failures. It receives only relevant, redacted telemetry and returns structured recommendations. It never has unrestricted shell access, direct credentials or authority over data deletion. Fleet validates actions, requests approval for sensitive changes, checks outcomes and records an audit trail.

AI is disabled by default. Users may connect a compatible local model runtime and choose their model; no download or provider account is required. All core functionality and saved structured policies work without AI. Benchmark policy translation accuracy, diagnostic success, overhead and policy violations before enabling automatic AI-assisted recovery.

## Architecture

- Desktop UI: React/TypeScript with Electron or an equivalent shell.
- Core: C++ for connectivity, monitoring, scheduling and orchestration.
- Hosts: Linux first; SSH pairing, Docker availability checks and authorized installation.
- Runtime: Docker Engine and Compose for workload deployment; persistent storage for stateful services.
- Networking: SSH tunnels for local access; private cross-host service connectivity and discovery as subsequent milestones. Cross-network access requires separately designed connectivity and possibly user-provided relays.
- State: SQLite for paired devices, resource definitions, policies and history.
- AI: Optional compatible local inference endpoint (e.g. Ollama); structured outputs and strict action validation.

Use conventional algorithms for placement, capacity management, known recovery and policy enforcement. Persistent volumes are not backups; stateful migration and failover need explicit data safety guarantees.

## Development milestones

1. Pair Linux hosts securely and discover system capacity.
2. Provision and manage Docker containers; expose services through authenticated tunnels.
3. Provision databases and object storage with persistent data.
4. Deploy projects with service coordination, health checks and scheduling.
5. Build cross-host private connectivity and service discovery.
6. Implement structured policies, bounded recovery, safety validation and audit logs.
7. Add optional natural-language policy generation and diagnostic AI; benchmark against the non-AI baseline.
8. Improve backups, safe recovery, cross-network support, documentation, packaging and UI.

The initial end-to-end test should deploy a small web application with a frontend, API, PostgreSQL database and object storage bucket. Verify inter-service connectivity, persistence after container recreation, resource constraints and operation without AI.

## Interface

A bright, minimal desktop interface with three main resource areas and an optional interactive aircraft homepage. Projects, device capacity, policies and activity history should be easy to inspect through conventional navigation.
