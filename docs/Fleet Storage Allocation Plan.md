# Fleet — File Storage Allocation Implementation Plan

## Objective

Allow users to provision object storage on connected computers, manage files through Fleet, and access their buckets programmatically through an S3-compatible API. The physical files remain on the user's own hardware.

Reuse the completed SSH, Docker orchestration, networking, scheduling, and persistent-resource patterns from database allocation. No cloud account, custom storage engine, or AI component is required.

## 1. Storage model

Use **object storage**, not a shared filesystem or a Docker volume presented as a folder.

- A storage instance is a containerized S3-compatible service on a selected host.
- A bucket is a named collection of objects within that instance.
- An object consists of a key, file contents, and metadata. Folder-like prefixes can be presented in the UI, but they are not ordinary directories.
- A persistent Docker volume holds the provider's data and metadata.

Example: an application stores an uploaded profile photo as `avatars/user-123.jpg` in a bucket named `media`.

### Initial provider

Evaluate **SeaweedFS**, an open-source storage system with an S3-compatible gateway and a single-node mode (`weed mini`). Its single-node deployment is a practical starting point for Fleet. Pin a tested image version and digest rather than using latest in production.

For the MVP, use one dedicated storage instance per allocation, with one default bucket. Supporting additional buckets per instance can follow without changing the user-facing resource model. It is not necessary to implement distributed storage or combine disk space from multiple computers yet.

Reference: [SeaweedFS documentation and Docker quickstart](https://github.com/seaweedfs/seaweedfs).

## 2. Allocation workflow

1. User navigates to **File Storage** and clicks **Create Bucket**.
2. User enters a bucket name, estimated capacity, target device (Auto or manual), and optionally a project.
3. Fleet checks disk availability, host connectivity, Docker access, and architecture. Prefer a stable device for persistent data.
4. Fleet creates a unique resource ID and persistent volume, pulls the compatible storage image, and generates credentials.
5. Fleet launches the storage container with authenticated S3 access and private networking.
6. Fleet verifies the service with a signed S3 request, creates the requested bucket, and verifies permissions.
7. Fleet records the resource details and provides connection information and a file browser.

Capacity is initially a scheduling requirement, not a guaranteed filesystem reservation. Only advertise a hard bucket quota once the chosen provider's quota behavior has been verified.

## 3. Storage service deployment

Reuse DockerManager to pull and start the provider image, just as for PostgreSQL. No local Dockerfile build is needed.

Indicative deployment configuration:

```yaml
image: chrislusf/seaweedfs:TESTED_VERSION
command:
  - mini
  - -dir=/data
  - -s3.port=8333
  - -s3.config=/etc/seaweedfs/s3.json
volumes:
  - fleet-storage-data:/data
  - /secure/host/path/s3.json:/etc/seaweedfs/s3.json:ro
ports:
  - "127.0.0.1:18333:8333"
restart: unless-stopped
```

This is a conceptual Compose service fragment, not a ready-to-run installer. Select a tested version, generate a unique named volume, supply protected credentials, and verify supported flags and persistence locations against that release. Disable unused services (including WebDAV and admin interfaces where supported), isolate internal service ports and expose only the authenticated S3 endpoint to consumers. Test that unauthenticated and cross-bucket requests are denied.

Use a dedicated backend network. A gateway or narrowly scoped proxy can expose only the S3 API to project networks; do not simply attach every unauthenticated internal provider port to a shared application network.

## 4. S3 compatibility and application access

Integrate an S3 client SDK in Fleet's trusted backend or Electron main process. The renderer calls a restricted IPC interface; it never receives unrestricted administrator keys. Reuse the provider's existing API instead of writing a custom file transfer protocol.

### Local application access

Use the existing SSH tunneling system to expose a private local endpoint:

```text
MacBook:18333 → SSH tunnel → storage host:18333 → S3 gateway:8333
```

Show the following connection details:

- Endpoint URL (example: http://127.0.0.1:18333)
- Bucket name
- Access key ID
- Secret access key (reveal/copy on explicit request)
- Region (example: us-east-1, if supported by the provider)
- Path-style addressing requirement

For example, an external application using the AWS JavaScript SDK could configure:

```javascript
const client = new S3Client({
  endpoint: "http://127.0.0.1:18333",
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY
  }
});
```

The sample assumes the SDK is installed and the tunnel is active. Never embed actual credentials into frontend code.

### Container access

Provide a stable endpoint through Fleet's existing private project network, for example `http://storage:8333`. Use an isolated gateway when required to limit access to the S3 API. Applications on other hosts should connect through Fleet's existing cross-device network with authenticated, encrypted transport as appropriate.

Applications must not use the Mac's localhost endpoint from inside a remote container.

## 5. File management and UI

### File Storage page

Display each bucket with its owning device, state, objects/usage where available, and estimated allocated capacity.

### Bucket detail page

Implement the core S3 functions:

| UI action | S3 operation |
| --- | --- |
| Create bucket | CreateBucket |
| Browse objects and prefixes | ListObjectsV2 |
| Upload file | PutObject |
| Download file | GetObject |
| Inspect file | HeadObject |
| Delete file | DeleteObject |
| Delete empty bucket | DeleteBucket |

Support file selection, drag-and-drop upload, download progress, cancellation, pagination, and understandable error states. Stream file contents rather than loading entire files into memory. Add multipart uploads for larger files after basic transfers work; clean up abandoned uploads.

Use object keys safely when downloading files: never allow keys to escape the selected destination directory. Folder browsing can be implemented with prefixes and delimiters.

## 6. Persistence and lifecycle

- Keep all provider data and metadata in persistent storage on the allocated host.
- Store the device ID, image version, container ID, volume ID, bucket name, endpoint, credential reference, and desired/observed state.
- Reconcile resources after Fleet or a host restarts. Use stable labels to prevent duplicate instances on retries.
- If a storage host is offline, mark its data unavailable rather than creating an empty replacement bucket.
- Separate stopping the service, removing its container while retaining the volume, deleting a bucket, and destroying all persistent storage.
- Require explicit authorization before destructive actions. Never automatically erase nonempty buckets.
- Monitor logical object usage and actual host free disk separately. Reject allocations that cannot fit and warn before disk exhaustion.
- Use bucket-scoped application credentials; deny anonymous access, protect administrative credentials, and keep secrets out of logs, image builds and renderer state.
- A Docker volume is not a backup. Design independent backup/restore before offering durability guarantees.

## 7. Backend architecture

```text
StorageManager
├── S3StorageProvider
│   ├── Deployment template
│   ├── Credentials and bucket permissions
│   ├── Readiness verification
│   └── Bucket/object operations
├── TransferManager
│   ├── Streaming upload/download
│   ├── Progress and cancellation
│   └── Multipart upload (later)
├── ResourceRepository
├── CredentialStore (reuse)
└── NetworkManager / DockerManager (reuse)
```

Expose asynchronous methods such as createStorage, createBucket, listObjects, uploadObject, downloadObject, deleteObject, getConnectionInfo, getStorageStatus, and removeInstance. Keep Docker provisioning separate from S3 data operations.

## 8. Testing and completion criteria

Use disposable Ubuntu VMs with the current Fleet implementation.

- [x] Provision a storage allocation on a selected device.
- [x] Provision an allocation using automatic host selection.
- [x] Establish an authenticated S3 connection through the Mac's SSH tunnel.
- [x] Create a bucket; upload, list and download a small file.
- [x] Verify downloaded content matches the original using SHA-256.
- [x] Upload/download from a backend container on another device.
- [x] Verify unauthenticated access and unauthorized bucket access fail.
- [x] Verify only the intended S3 endpoint is reachable.
- [x] Recreate the storage container with its original volume; confirm files and metadata remain.
- [x] Restart Fleet and the VM; verify reconnect and persistence.
- [x] Test insufficient disk, port conflicts, failed image pull, interrupted transfer and offline host.
- [x] Verify removal and deletion are separate actions, with safeguards.

Verified on the disposable Multipass VMs (`fleet-ubuntu`, `fleet-worker`) on 2026-12-18, including a Mac-side S3 client through the Fleet SSH tunnel and a backend container on the other VM using the project-network alias. The SeaweedFS core and S3 gateway stay on a dedicated backend network; only a pinned nginx stream proxy is attached to the project network and publishes the loopback port. All test resources, containers, volumes, networks, credential files and downloads were removed afterward.

## 9. Later enhancements

- Storage quotas with verified enforcement, usage reporting, multipart transfer reliability.
- Multiple buckets per instance, per-bucket permissions and credential rotation.
- Presigned URLs, versioning, lifecycle rules, encryption and independent backups.
- Storage migration, replication and distributed capacity across devices.
- Optional ordinary shared-folder or filesystem access as a distinct resource type.
- AI-assisted policies after the core resource workflows are stable.

**First milestone:** Create a bucket on a VM, upload and download a file through Fleet, connect to the same bucket using a standard S3 client, and confirm the file survives container recreation.
