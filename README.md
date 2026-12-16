# Fleet

Fleet is a free, open-source desktop app that turns the computers you already own into your own personal cloud. Instead of paying for cloud hosting to run apps, databases or store files, Fleet lets you provision those resources on your spare machines — desktops, laptops, home servers — over your local network. There is no mandatory account, no subscription, and no cloud AI provider. You keep full control of your hardware and your data. Fleet doesn't replace Docker or a hypervisor; it builds on them. It is focused on being as flexible as possible. For example: On top of having a laptop, you also have a PC running at home, but you use it in the evenings for gaming. So you might not want it to be running Docker containers while you are trying to play games. This is an example of how you can control your own parameters for the resources you provision. 

---

## 1. Main Features

### Containers
Run Docker containers on any compatible connected computer — a development server, a background worker, a build environment, or a whole web app.
- Deploy from a Docker image, a local Dockerfile, or a Docker Compose project.
- Set CPU and memory limits, environment variables, volumes, ports and health checks.
- Start, stop, restart, inspect, view logs and monitor resource usage.
- Open web apps through a normal `localhost` URL on your primary computer, exactly as if they were running locally.

### File Storage
Provision S3-compatible object storage buckets on the free disk space of your spare computers.
- Upload, browse, download and delete files through Fleet like a cloud drive.
- Applications connect programmatically using a standard object storage API, endpoint and credentials.
- Data lives on your own hardware and persists when the storage service restarts.
- Also supports managing persistent Docker volumes (kept distinct from buckets).

### Databases
Provision databases — starting with PostgreSQL — without installing database software on each machine.
- Fleet picks a suitable host, starts the database container with persistent storage, and gives you a connection string.
- Inspect tables and run SQL directly inside Fleet.
- Data survives stopping or recreating the database container.
- Access goes through SSH tunnels or the private network by default, never exposed publicly.

### Projects
Group the containers, databases and storage that belong to one application (for example: React frontend + API backend + PostgreSQL + a bucket).
- Deploy a whole Docker Compose project to one computer, with services talking to each other by name.
- Manage the project as a unit while still inspecting each service individually.
- Later: spread services across multiple computers with Fleet-managed connectivity.

### Automatic Device Selection (Scheduling)
You don't need to pick a machine for every resource.
- Fleet checks which devices are online, compatible, allowed by your policies and have enough spare CPU, memory or disk.
- It ranks the remaining devices by what the workload needs (a database prefers an always-on machine with fast storage; a build prefers CPU).
- You can always override and choose a specific computer, and see exactly where everything runs and why it was chosen.

### Infrastructure Policies
Define rules in plain structured settings for how Fleet should behave, fleet-wide, per device, per project or per resource.
- Distinguishes **strict restrictions** (e.g. "keep 8 GB RAM free on my desktop") from **preferences** (e.g. "prefer always-on computers for databases").
- Examples: don't place workloads on laptops on battery; restart a failed stateless container at most twice in five minutes; ask before moving a database; never delete persistent data automatically.
- If rules conflict or can't be satisfied, Fleet explains why instead of guessing.

### Algorithm-First Recovery & Optional Local AI
- A lightweight monitor watches host metrics, container events, health checks and logs.
- Known problems are handled by rules and standard algorithms — no AI involved.
- AI is **entirely optional and disabled by default**. If enabled, Fleet only consults a local model you chose when the conventional engine can't resolve an unfamiliar failure.
- The model receives minimized, redacted diagnostic data and can only recommend from a small set of permitted actions (restart, resize, rollback, notify, ask for approval). Fleet validates and executes; the model never gets shell access, credentials or data-deletion power.
- Full audit trail of evidence, policy, proposed action and outcome.
- AI can also translate plain-English policies into structured rules for your review and approval.

---

## 2. Core Workflows (Plain English)

### Connecting a Computer
1. Fleet discovers reachable devices on your local network, or you enter an address manually.
2. You authorize the connection; Fleet verifies the device identity and connects over SSH using trusted credentials or keys.
3. Fleet inspects the machine: OS, CPU architecture, available CPU, memory, storage, and whether Docker is installed and accessible.
4. The device is remembered as a paired host, and Fleet periodically checks it is online and how much it can spare.

Only the primary computer needs Fleet installed. The other computers just need SSH enabled (and Docker for workloads). If SSH is off, Fleet shows clear instructions for enabling it once.

### Deploying a Container
1. You pick an image, import a local Dockerfile project, or import a Docker Compose project.
2. Fleet selects a suitable host automatically (or uses the one you chose).
3. Fleet checks Docker is ready; if it's missing, it offers to install or start it with your authorization.
4. Over SSH, Fleet pulls the image or transfers your project files securely and builds it, then starts the container with your CPU/memory limits, environment variables, storage and port mappings.
5. If the app needs to be reached from your primary computer, Fleet sets up an SSH tunnel and gives you a `localhost` URL.
6. You can view status, logs and resource usage, and start/stop/restart/remove the container. Closing Fleet never silently deletes running containers or their data.

### Creating File Storage
1. You create a bucket and state how much space you expect to need.
2. Fleet picks a host with enough disk and, if needed, starts an S3-compatible storage service in a container.
3. Fleet creates the bucket, attaches persistent storage and monitors space/quota.
4. You upload, browse, download and delete files in Fleet, or connect apps using the endpoint and credentials.
5. Restarting the service keeps your data. Deleting a bucket or its data always requires explicit confirmation.

### Provisioning a Database
1. You choose a database type, name and credentials (PostgreSQL to start).
2. Fleet picks a suitable host and starts the database container with persistent storage attached.
3. Fleet waits until it's ready and hands you a connection string.
4. You can inspect tables and run SQL inside Fleet; apps connect through the tunnel/private network, not a public port.
5. You can restart or upgrade the database without deleting data. Backups are treated separately — a persistent volume is not a backup.

### Deploying a Project
1. Import a Docker Compose project describing your services.
2. Fleet deploys it to a single host; Docker's internal network lets services reach each other by name (e.g. backend → `db`).
3. Fleet manages the project as one unit with health checks, while still letting you inspect each service.
4. Future versions spread services across devices using SSH tunnels, then a private mesh network.

### When a Host Goes Offline
1. Fleet clearly shows the host as unreachable — it does not assume resources were deleted.
2. When the computer reconnects, Fleet inspects Docker to recover the real state of workloads and re-establishes tunnels.
3. Stateless containers may later be restarted on another available machine; stateful data (databases, buckets) is never moved automatically without a safe backup/migration path.

### Handling a Failure (Recovery)
1. Monitoring detects an event (container exit, failed health check, resource spike, error logs).
2. Fleet checks your rules and known recovery procedures. If the fix is known and allowed, it acts — no AI needed.
3. If there are multiple measurable options, standard algorithms rank them.
4. Only if the problem is genuinely ambiguous and you've configured a local model, Fleet sends minimized diagnostic info to it for a recommendation.
5. Fleet validates any recommendation against your policies, available resources and safety limits, and executes or asks for approval.
6. Fleet verifies the outcome, records it, avoids repeating failed fixes, and notifies you with evidence if it can't resolve things.

### Setting Up Optional AI
1. Open AI settings and choose whether to enable assistance (off by default).
2. Fleet detects compatible local runtimes (e.g. Ollama) or lets you enter a trusted local endpoint and pick a model.
3. Fleet tests connectivity and the model's ability to return structured output; you can set time, memory and concurrency budgets and choose which device runs inference.
4. AI is invoked only on demand for ambiguous incidents, with rate limits and deduplication.
5. You can switch models, disable AI or remove it at any time; if unavailable, Fleet falls back to conventional management. Diagnostic data is never silently sent to a cloud provider.

---

## 3. Tech Stack

> Some choices are still open and may evolve as the project develops.

| Layer | Technology |
| --- | --- |
| **Desktop shell** | Electron (or another desktop framework) |
| **Frontend** | React + TypeScript |
| **Homepage / UI effects** | Three.js or React Three Fiber for the interactive 3D aircraft; React Bits for subtle UI effects |
| **Backend / core** | C++ — remote connections, resource monitoring, process management and workload orchestration |
| **Remote access** | SSH for authenticated command execution, file transfers (SFTP) and port forwarding/tunnels |
| **Container runtime** | Docker Engine and Docker Compose (initially driven via CLI over SSH; direct Engine API from C++ possible later) |
| **Local state** | SQLite — paired devices, projects, resource configs, policies and recovery history |
| **Object storage** | S3-compatible service running in a container on the user's host |
| **Databases** | PostgreSQL (initial support) in containers with persistent volumes |
| **Optional AI** | Local inference endpoint compatible with structured output (e.g. Ollama); embedded runtime such as llama.cpp considered later; no model bundled or downloaded by default |

### Design Principles
- **No mandatory account or cloud dependency.** Everything runs on hardware you own.
- **Linux hosts first** — Docker runs natively there; Windows and macOS support comes later.
- **Limits vs. reservations** — Docker CPU/memory limits cap usage, but Fleet separately tracks what it has reserved so it never promises the same capacity twice.
- **Conventional algorithms before AI** — placement, scheduling, policy enforcement and known recovery are deterministic code. AI is an optional assistant, never a requirement.
- **Safety first for stateful data** — persistent volumes are not backups; destructive actions require explicit confirmation.
- **Privacy by default** — credentials and logs stay local, secrets are filtered before anything reaches a model, and no diagnostic data leaves your devices unless you opt in.

---

## Development

Requires Node.js and npm.

```bash
npm install
npm run dev
```

| Script | Purpose |
| --- | --- |
| `npm run dev` | Start the Electron app with hot reload |
| `npm run build` | Build the main, preload and renderer bundles into `out/` |
| `npm run preview` | Run the production build locally |
| `npm run typecheck` | Type-check the Node and web code |

### Project Structure

```
src/
  main/       Electron main process (window lifecycle, IPC handlers)
  preload/    Secure bridge exposed to the renderer via contextBridge
  renderer/   React + TypeScript UI
  shared/     Types shared between processes
```

---

## Further Reading

- [`docs/Fleet Design Doc.md`](docs/Fleet%20Design%20Doc.md) — full design document and roadmap
- [`docs/Fleet Design Doc - Revised Draft.md`](docs/Fleet%20Design%20Doc%20-%20Revised%20Draft.md) — concise revised draft
- [`docs/Fleet_Mockup.html`](docs/Fleet_Mockup.html) — UI mockup

The biggest constraint is that since we are not using Tailscale or other kinds of VPN, the app can only work if all the machines are on the same network . 