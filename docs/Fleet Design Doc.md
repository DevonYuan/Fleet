# What is the app? What problem does it solve?

### Explain in plain English, why this app should be built.

I have always found it frustrating that, despite owning multiple computers, I can only actively use one at a time. Why should the rest of my hardware sit idle when it could be contributing to whatever I am working on?

Fleet is a lightweight desktop app that allows me to provision computing resources using my spare devices. Instead of paying for cloud services to run applications, host databases or store files, I can use the hardware I already own. The goal is to provide a personal alternative to cloud infrastructure, with no mandatory account or cloud subscription, while giving users greater privacy and control over their data.

### What makes it different from similar existing software?

Fleet is a personal cloud infrastructure platform, not a replacement for Docker or a hypervisor. It builds on existing technologies to let users provision compute, databases and file storage using computers they already own. Docker is the initial execution technology; virtual machines could be supported later without changing the purpose of the app.

There are already tools that manage multiple Docker hosts, schedule workloads, recover failed containers and provision databases. These capabilities alone are not what makes Fleet different. I want Fleet to focus on **resource-efficient, policy-driven infrastructure management for personal computers**. A computer might be idle in the morning, used for gaming in the evening, or disconnected when its owner takes it somewhere. Fleet should take those changing conditions into account rather than treating every device like a dedicated server.

The user should be able to define rules for how their resources are allocated and how Fleet responds to problems. Fleet should use standard algorithms and predefined recovery procedures whenever possible. If it encounters an ambiguous problem that those methods cannot adequately resolve, it can optionally consult a lightweight local AI model. The model should help interpret unfamiliar failures and choose among permitted recovery strategies, not replace the scheduler or continuously monitor the computers.

The AI is entirely optional. Users can run Fleet without downloading a model, choose a compatible local model themselves, or connect to a compatible model runtime they already operate on their own hardware. I can recommend a model based on testing, but Fleet should not force a particular model or require a cloud AI account.

The intended distinction is the combination of personal cloud provisioning, personal-device-aware scheduling, user-defined automation and algorithm-first local AI assistance. These concepts already exist individually in infrastructure tools, and local AI support is not unique to Fleet. The goal is to integrate them into a lightweight desktop experience that is useful even without AI.

Resources are allocated to individual computers rather than combining their physical CPU and memory into one machine. Each computer retains its existing operating system and can continue being used normally.

### Who is the intended audience?

The intended audience includes solo developers, students and small startup teams who frequently work in development environments that require computing resources and may not be able to, or may not want to, pay a hefty cloud bill. More broadly, it is designed for anyone who owns multiple computers and wants to make better use of their existing hardware without purchasing additional equipment or paying for cloud hosting.

# What are the core features of the MVP?

Based on the intended audience, the three things I want to prioritize building are:

1. **Containers.** The user should be able to run Docker containers on any compatible connected computer. This could be a development server, a background worker, a build environment or an entire web application made up of several containers. Users should be able to choose a Docker image, allocate CPU and memory limits, configure ports and environment variables, and start, stop or inspect containers. If a container hosts a website, the user should be able to access it through a standard localhost URL on their primary computer. It should feel as though the application is running locally, even when it is not.

2. **File storage.** The user should be able to provision object storage buckets based on the available disk space on their spare computers. They should be able to upload, download and browse files through Fleet intuitively, just as they would browse Google Drive or OneDrive. Developers should also be able to access buckets programmatically through an object storage API. The files themselves would live on the user's own hardware. Persistent Docker volumes can also be managed in this section, but a volume and an object storage bucket are different types of storage.

3. **Databases.** The user should be able to provision databases, initially PostgreSQL, without manually installing database software on each computer. They should be able to connect their applications to these databases, view tables and execute SQL through Fleet. Database files should be stored persistently so that stopping or recreating a container does not delete the data.

I picked these three features because compute, file storage and databases are some of the most common resources needed by applications. Docker can serve as the underlying technology for all three, while Fleet presents them as distinct features so users do not need to understand containerization to use a database or storage bucket.

The actual location of a resource should not be the user's concern by default. Fleet should automatically select a suitable host based on available resources and the user’s policies, while allowing the user to select a specific computer or inspect where anything is running whenever they want. Automatic scheduling and policy-driven management should be shared capabilities across all three features, not separate resource types. The first release should work entirely without AI.

# What goes on behind the scenes?

### Tech stack — To be decided

I am building Fleet independently as a longer-term personal project rather than as a hackathon submission. I want to use it as an opportunity to develop experience in C++, networking, concurrency and systems programming. I do not need to write a container runtime or hypervisor from scratch to achieve that.

A tentative tech stack is:

- Electron or another desktop framework for the application shell.
- React and TypeScript for the frontend, with Three.js or React Three Fiber for the interactive aircraft homepage and React Bits for subtle UI effects.
- C++ for the backend, which would handle remote connections, resource monitoring, process management and workload orchestration.
- SSH for authenticated remote command execution, file transfers and port forwarding.
- Docker Engine and Docker Compose for container and application provisioning.
- A local database, such as SQLite, for remembering paired devices, projects, resource configurations, user policies and recovery history.
- An optional local model integration, initially through a compatible local inference endpoint (for example, Ollama). An embedded runtime such as llama.cpp could be evaluated later. No model is bundled or downloaded by default.

The exact desktop framework and libraries are still open to change. Initially, Fleet can control Docker through its command-line interface over SSH. Later, I can consider integrating the Docker Engine API directly from C++ if that gives me better control over performance, monitoring or error handling.

### Connecting computers

The first version should work when the user's computers are on the same local network. The user should not need to create a Fleet account, and setup should be as fast as possible. Ideally, the full Fleet application only needs to be installed on the primary computer. The other computers need a reachable SSH server and whatever runtime their workloads require, but not necessarily Fleet itself.

The connection workflow would be:

1. Fleet discovers reachable devices where possible, or lets the user enter a device's address manually.
2. The user authorizes Fleet to connect to the selected computer. Fleet verifies its identity and establishes an SSH connection using trusted credentials or keys.
3. Fleet checks the computer's operating system, processor architecture, available CPU, memory and storage, and whether Docker is installed and accessible.
4. Fleet remembers the paired device and periodically checks whether it is online and what resources are available.

If SSH is not already enabled, the user may need to enable it on the remote computer once. Fleet should provide clear setup instructions rather than assuming it can remotely configure a device it cannot yet access.

### Workflows for the MVP features

#### Containers

1. The user creates a container by selecting an image or importing a local project with a Dockerfile. For applications made up of multiple services, the user can import a Docker Compose project.
2. Fleet automatically selects a suitable connected computer based on available resources and user policies, or uses the device selected by the user.
3. Fleet checks that Docker is ready on that device. If necessary, it offers to install or start Docker with the user's authorization.
4. Fleet connects through SSH and tells Docker to download an existing image or build one from the project's files. For a local project, Fleet transfers the required files securely to the remote computer.
5. Docker starts the container with the requested CPU and memory limits, environment variables, storage and port mappings.
6. If the application needs to be accessed from the primary computer, Fleet creates an SSH tunnel and provides a localhost URL. The user does not need to manually work out remote IP addresses or port numbers.
7. Fleet displays the container's status, logs and resource usage, and allows the user to start, stop, restart or remove it. Closing Fleet should not silently delete running containers or their data; the user should be able to choose when workloads stop.

#### File storage

1. The user creates a bucket and specifies how much storage they expect to need.
2. Fleet selects a host with sufficient disk space and, if necessary, starts an S3-compatible object storage service in a container.
3. Fleet creates the bucket and attaches persistent storage on that computer. It monitors available space and applies a storage quota where the chosen backend supports it.
4. The user can upload, browse, download and delete files through Fleet. Applications can also connect using the storage service's endpoint and credentials.
5. Fleet retains the storage when the service stops or is recreated. Deleting the actual bucket or its underlying data should require explicit confirmation.

A simpler file transfer feature could also use SFTP directly for ordinary folders, but bucket storage should provide actual object storage functionality rather than merely renaming a folder as a bucket.

#### Databases

1. The user selects a database type, name and credentials. PostgreSQL is a reasonable starting point.
2. Fleet selects a suitable host and starts a database container with a persistent volume attached.
3. Fleet waits until the database is ready to accept connections and provides a connection string for the user's application.
4. Fleet provides a SQL interface so the user can inspect tables and execute queries. Database access should use authenticated connections through the private network or SSH tunnels rather than exposing database ports publicly by default.
5. The user can restart or upgrade the database service without intentionally deleting its stored data. Backups should be handled separately because a persistent volume is not a backup.

#### Projects

A project is a collection of containers, databases and storage resources that belong to the same application. For example, a web app might contain a React frontend, an API backend, a PostgreSQL database and an object storage bucket.

Initially, Fleet should support deploying an entire Docker Compose project on one computer. Docker handles the internal network so the backend can communicate with the database using its service name. Fleet manages the project as a unit while still allowing individual services to be inspected.

Later, Fleet should allow services belonging to the same project to run on different computers. The user should be able to see their relationships, select hosts or let Fleet recommend them, without having to configure every connection manually.

### Any foreseeable roadblocks?

#### 1. Installing dependencies automatically

Just because Docker is installed on the primary computer does not mean it is installed on the computer that will run the workload. Fleet should check for Docker after connecting through SSH. If it is missing, Fleet should detect the operating system and offer to install it using the appropriate official installation method. The user must authorize any changes requiring administrator privileges.

Once installation finishes, Fleet should verify that the Docker engine is running and that the connected user has permission to use it. If the installation fails, requires a restart or is unsupported, Fleet should explain what happened and let the user retry rather than proceeding as if everything worked.

Linux hosts should be supported first because Docker Engine can run directly on Linux. Windows and macOS require additional runtime and virtualization setup, which may involve administrator approval, operating system requirements, licensing conditions or a restart. Fleet cannot guarantee completely unattended installation on every computer.

Docker access can grant extensive control over a host, so Fleet should not disable authentication, store administrator passwords unnecessarily or silently grant unrestricted privileges.

#### 2. Making remote applications feel local

If a React development server runs on port 5173 inside a container on a spare computer, that does not automatically make it available at localhost:5173 on the primary computer.

Fleet should first ask Docker to publish the container's port on the remote host, preferably only on that host's loopback interface. Fleet then creates an SSH tunnel from an available port on the primary computer to the published port on the remote host. When the user visits the localhost URL provided by Fleet, the browser's requests travel through the tunnel to the container. The browser renders the website normally; Fleet does not need to stream a remote desktop.

If the desired local port is already occupied, Fleet should choose another available port or let the user choose one. It should remember the mapping and clean up tunnels when they are no longer needed.

#### 3. Making containers communicate with one another

A frontend, backend and database may run in separate containers. When they all run on the same computer, Docker Compose can create a shared network and let services communicate using their names. A browser running outside Docker cannot resolve these internal names, so frontend API requests need a published endpoint or a proxy that forwards them to the backend.

The more difficult case is when the backend runs on device A and the database runs on device B. Standard Docker Compose networking does not automatically extend across physical computers.

Fleet could first solve this with SSH tunnels between hosts. It would identify the services that need to communicate, establish the appropriate tunnels and provide reachable addresses to those services. The tunnel endpoint on a host must also be reachable from its container network; localhost inside a container refers to that container, not the host.

Eventually, I would like to investigate a private mesh or overlay network so services can communicate across devices using stable private addresses. Fleet would still need to handle service discovery, authentication and reconnection. This is a longer-term feature, not a requirement for the first working version.

#### 4. Connecting computers across different networks

The first version should focus on devices connected to the same network. However, I would eventually like to access a computer at home while using my laptop at university or on another network, without manually configuring router port forwarding.

SSH alone does not solve this problem. Fleet would need a way for devices behind different routers and firewalls to reach each other. I want to explore peer-to-peer networking, private VPNs and NAT traversal. If a direct connection cannot be established, a relay may be necessary. That introduces a possible infrastructure cost or a need for the user to provide a reachable relay.

This may also require a lightweight background service on remote devices, which would be a change from the initial SSH-only approach. The goal is to avoid mandatory external accounts and minimize setup, but reliable connectivity across every network cannot be guaranteed.

#### 5. Synchronizing local project files

If I edit a project on my primary computer while its container runs remotely, the remote container needs access to the updated files.

For the first version, Fleet can transfer the project files over SSH/SFTP before building or running it. For development environments that need hot reload, Fleet can watch for changes and synchronize only modified files into a remote project directory mounted into the container. Some changes, such as dependency or Dockerfile changes, may require rebuilding the image.

Fleet should respect ignore rules, avoid transferring unnecessary files and handle secrets separately. Environment variables and credentials should be transferred only when needed and should not appear in logs or be uploaded to a third-party Git repository. Git and GitHub can remain optional sources for projects, rather than requirements.

#### 6. Handling computers that go offline

What happens when a computer turns off, goes to sleep or loses its network connection? The containers, databases and files hosted on it become temporarily unavailable. Fleet should clearly communicate that the host is unreachable rather than immediately assuming the resources have been deleted.

When the computer reconnects, Fleet should inspect Docker to recover the actual state of its workloads and recreate any necessary tunnels. Where appropriate, Docker restart policies can help services resume after a reboot.

For stateless containers, Fleet could eventually restart an equivalent workload on another available computer. Stateful resources are harder: database and file storage data do not automatically move with the container. Fleet would need backups, replication or a safe data migration process before it could offer automatic recovery on another host. I do not want to risk data loss or conflicting copies just to make failover appear seamless.

#### 7. Choosing the right device and managing resources

Fleet needs to know how much CPU, memory and disk space each computer can spare before deploying a workload. The user should be able to reserve resources for personal use so their computers can still be used normally.

When a resource is requested, Fleet should first eliminate devices that are offline, incompatible, prohibited by a policy or unable to satisfy the requested resources. It then ranks the remaining devices using criteria appropriate to the workload. A database might benefit from a reliable, always-on computer with fast storage, while a temporary build might benefit from a powerful CPU. Storage buckets need sufficient disk capacity. Fleet should recheck availability before deployment, track outstanding allocations and account for concurrent requests so it does not promise the same capacity twice.

The first version can use straightforward scoring and filters rather than AI. Docker CPU and memory limits restrict usage but do not guarantee dedicated hardware; Fleet should distinguish limits from its own scheduling reservations. If no suitable device exists, it should explain why instead of silently exceeding the user's limits.

#### 8. User-defined infrastructure policies

I want users to be able to decide how Fleet behaves, rather than relying on a single automatic recovery or scheduling strategy. Policies can apply to the whole fleet, individual computers, projects or resources. The initial interface should use structured settings that are easy to understand and validate. For example:

- Keep at least 8 GB of RAM available for personal use on my desktop.
- Do not place new workloads on laptops running on battery power.
- Prefer always-on computers for databases and storage.
- Restart a failed stateless container at most twice within five minutes.
- If an update fails its health checks, restore the previous known-good application version when safe.
- Ask before relocating a database or restoring a backup; never delete persistent data automatically.

Fleet should distinguish strict restrictions from preferences. A preference for the fastest computer should not override a restriction against using a computer on battery power. If policies conflict or cannot be satisfied, Fleet should explain the conflict and ask the user rather than guessing. Later, optional AI could help translate plain-English rules into structured policies, but the user should review and approve the resulting rules before they take effect.

#### 9. Algorithm-first recovery and optional local AI

Docker already provides restart policies and, in Swarm mode, service recovery and configurable rollback. I want to reuse those mechanisms where appropriate rather than implement them from scratch. Fleet's own management layer should handle decisions that depend on the user's policies and the state of their personal computers.

The decision-making workflow should be:

1. A lightweight monitoring process collects relevant host metrics, container events, health checks and application logs. It detects an event that might require action.
2. Fleet checks the user's rules and known recovery procedures. If the problem is understood and a permitted solution exists, it handles it without AI.
3. If there are several measurable choices, Fleet uses standard algorithms to rank them. For example, selecting a replacement host can be handled through resource availability and compatibility checks.
4. If the problem is genuinely ambiguous and a model has been configured, Fleet sends only the relevant, minimized diagnostic information to that local model. The model can recommend an action, explain the evidence or abstain if it cannot identify a suitable solution.
5. Fleet independently validates any proposed action against the user's policies, available resources, current state and safety restrictions. It executes only an allowed, supported operation, or requests approval if necessary.
6. Fleet verifies whether the action worked, records what happened and avoids repeatedly applying unsuccessful fixes. If it cannot resolve the problem, it notifies the user with the available evidence.

For example, if a container has clearly exceeded its memory limit, a normal rule can determine whether increasing that limit is permitted. There is no reason to invoke AI simply because the container crashed. If a service repeatedly fails with unfamiliar errors despite healthy host resources, Fleet could ask a configured local model to interpret the relevant logs and propose a recovery strategy.

Rollback, restart and failover are different operations. Rolling back an application image or service configuration does not undo database migrations or restore persistent data. Fleet should not automatically relocate stateful services without a safe data recovery process, nor start a second writable copy simply because the original host is unreachable. Known-good configurations, health checks, bounded retries, cooldowns and backup verification should be handled by conventional code.

#### 10. Letting users choose their own AI model

Fleet should not require users to download an AI model during installation or device pairing. AI assistance should be disabled by default, and all core provisioning, monitoring, scheduling and supported rule-based recovery must work without it.

If a user chooses to enable AI assistance, Fleet should let them select a supported local model or connect to an existing compatible inference runtime on their own computer or another trusted device in their fleet. Fleet can recommend a lightweight quantized model after benchmarking it, initially investigating models in the 1–3 billion parameter range. The recommendation is optional, not a mandatory dependency, and larger models can be supported if the user's hardware and runtime allow them. Compatibility depends on the runtime, model format and ability to return reliable structured output; arbitrary models should not be assumed to work.

The setup workflow should be simple:

1. The user opens the optional AI settings and chooses whether to enable assistance.
2. Fleet detects compatible configured runtimes where possible, or lets the user enter a trusted local/private endpoint and choose an available model. If no model exists, Fleet can provide setup instructions or offer an explicitly authorized download later. It should show the expected download size and resource requirements before any installation.
3. Fleet verifies connectivity and tests the model on a small structured diagnostic task. The user can choose which device runs inference and set time, memory/context and concurrency budgets where supported by the runtime.
4. Fleet invokes the model only when the conventional decision engine cannot adequately resolve an event. It deduplicates repeated incidents, limits inference frequency and reuses verified diagnoses only when the conditions still match.
5. The user can switch models, disable AI or remove its configuration at any time. If the model is unavailable, too slow or returns an invalid response, Fleet falls back to conventional management and asks the user where necessary. It must not silently send diagnostic data to a cloud provider.

Fleet should not give the model direct SSH credentials, unrestricted shell access or permission to execute arbitrary commands. The model returns a recommendation from a limited set of supported actions, such as restart, resize, rollback, notify or request approval. The backend independently validates those actions. Logs and application output are untrusted data and may contain secrets or instructions intended to manipulate the model; Fleet must filter sensitive information and never treat log text as authorization. Destructive operations and sensitive data restoration require explicit user approval. The user should be able to inspect an audit trail showing the evidence, policy, proposed action and verified outcome.

For the first version, AI can operate in recommendation-only mode. Once the diagnostic quality has been measured, I can allow explicitly approved low-risk actions to execute automatically. A small model may not be capable of diagnosing every problem, and the ability to abstain is important.

#### 11. Measuring whether AI actually adds value

I want to benchmark an algorithm-only implementation against the hybrid implementation using repeatable failure scenarios, and optionally an AI-first diagnostic baseline. Useful measurements include recovery success, time to recovery, inference frequency, peak memory and CPU overhead, incorrect recommendations, unnecessary actions and policy violations. AI-first experiments should run in a controlled test environment without unrestricted execution.

The aim is to demonstrate whether the fallback model improves recovery or diagnosis enough to justify its resource usage. I should choose the recommended model based on these measurements rather than model size alone. No particular recovery rate or performance improvement should be promised before testing.

# Name and interface

The name is Fleet, because the user has a fleet of devices ready to go.

The home page should retain the original bright, minimalistic aesthetic and interactive 3D aircraft. Clicking the fuselage should open containers, clicking one wing should open databases, and clicking the other should open file storage. The camera should move smoothly towards the selected part. The interface should sit somewhere between technical and minimalistic, without looking like a futuristic command center.

The aircraft is a navigation tool, not a requirement for managing resources. A conventional view should also be available for users who prefer it or have less capable hardware. The actual management screens should be simple and practical, with the three main resource types kept distinct. Policies, automation history and optional AI settings should live in a shared settings or activity area rather than adding another aircraft section. The app should clearly distinguish an algorithmic action from an AI recommendation.

# How to demo the app?

Fleet should eventually have a simple marketing website with a download link, documentation and instructions for trying the app. The demo should showcase how seamlessly developers can use spare hardware, rather than how impressive the sample application itself is.

### Demo 1: Containers and databases

I will build a minimal guestbook web app consisting of a simple frontend, a Go backend and a PostgreSQL database. Each service can run in its own container, with Docker Compose describing how they work together. The database will use a persistent volume.

1. Connect to a secondary computer through Fleet.
2. Check whether Docker is available and demonstrate the first-time installation workflow if needed.
3. Import the demo's Docker Compose project and deploy it to the secondary computer.
4. View the running containers, their logs and resource usage through Fleet.
5. Open the web app through a localhost URL created by Fleet.
6. Submit a guestbook message, then query the database using SQL through Fleet to verify the message was stored.
7. Recreate the database container while retaining its volume, and verify that the message is still present.

A later version of the demo could move the database to a third computer and demonstrate cross-device service connectivity.

### Demo 2: File storage

File storage can be demonstrated independently of the web app.

1. Provision an object storage bucket on a connected computer.
2. Upload a file from the primary computer.
3. Browse the bucket through Fleet.
4. Download the file and verify that it is unchanged.
5. Restart the storage service and verify that the file is still available.

### Demo 3: Policy-driven management and optional AI

1. Pair two computers with different available resources and set a simple host policy, such as reserving memory on one device.
2. Provision an application and show why Fleet selected its host using a conventional algorithm.
3. Trigger a known, recoverable failure in a disposable stateless test container and demonstrate rule-based recovery without any model installed.
4. Optionally connect a user-selected local model and introduce an unfamiliar application error that the predefined recovery rules cannot explain.
5. Show the model's proposed diagnosis, the policy validation and the approval or recommendation interface. If the model cannot provide a valid recommendation, show the fallback notification.
6. Disable the model and demonstrate that provisioning and ordinary recovery continue to work.

The demo should use disposable resources and synthetic failures rather than risking real user data.

### Setup

The demo project should be bundled with Fleet or made available through its GitHub repository, with Dockerfiles and a Compose configuration. Users should not need to install Go, Node.js or PostgreSQL individually on the remote device. Docker and SSH are the required infrastructure; Fleet should manage Docker setup where supported and provide guidance for any steps that require manual authorization.

# Development roadmap

Since I am building Fleet independently, I want to focus on getting a complete workflow working before expanding the scope. The aim is not to finish every feature within a hackathon time limit, but to build a reliable foundation and develop the more difficult systems features incrementally.

1. **Remote device management:** establish SSH connections, pair devices and collect system resource information.
2. **Container provisioning:** detect or install Docker on supported Linux hosts, then create, start, stop, remove and inspect containers.
3. **Remote application access:** implement port mapping, SSH tunnels, logs and local project file transfers.
4. **Databases and file storage:** implement PostgreSQL provisioning, persistent volumes, object storage buckets and their management interfaces.
5. **Projects and scheduling:** support Docker Compose deployments, automatic resource-aware host selection and manual overrides. Complete the guestbook and file storage demos.
6. **Policy-driven management:** implement structured user rules, event monitoring, bounded recovery procedures, safety validation and an audit trail. These first six stages define the initial, AI-independent MVP.
7. **Optional local AI assistance:** integrate one compatible local runtime, allow user-selected models, implement on-demand diagnostic recommendations and benchmark the hybrid approach. Add carefully restricted automatic execution only after validation.
8. **Distributed workloads:** connect services running on different physical computers and improve disconnection handling, backups and safe recovery.
9. **Cross-network connectivity and platform support:** investigate private networking and NAT traversal, then expand host support beyond Linux.
10. **Reliability and polish:** improve testing, security, packaging and the 3D interface. Build the marketing website and documentation when the core workflow is stable.

# Longer-term expansion and monetization

- Improve cross-device scheduling, service recovery, backups and safe migration of persistent data.
- Expand optional local AI diagnostics, model compatibility and natural-language policy authoring, guided by measured accuracy and resource overhead.
- Explore personal-device-aware scheduling, such as battery status, foreground activity and workload priorities, using conventional algorithms wherever possible.
- Evaluate additional compute providers, including virtual machines, without committing to VM support in the initial release.
- Explore optional paid identity and access management (IAM) features for teams, while preserving a no-mandatory-subscription experience for personal use.
- Revisit the additional monetization idea described in the separate document.

The core value of Fleet should remain the ability to use hardware the user already owns, rather than requiring them to pay for another cloud platform. Electricity, hardware and any optional relay infrastructure still have costs, so Fleet should not promise that every deployment is entirely cost-free.
