# Basic Web Test Container

An extremely basic Nginx container with a static page, used to verify Docker and Fleet's Phase 2 remote container management.

## Build and run

Run these commands on the device that has Docker installed:

```bash
docker build -t fleet-test-basic-web .
docker run -d --name fleet-test-basic-web -p 127.0.0.1:8080:80 fleet-test-basic-web
```

The port is published on the remote host's loopback interface (`127.0.0.1`), matching Fleet's default so it can be reached through an SSH tunnel.

## Verify

On the Docker host:

```bash
curl http://127.0.0.1:8080
```

Or connect from Fleet and view the container's loopback tunnel.

## Stop and remove

```bash
docker rm -f fleet-test-basic-web
```

## Files

- `Dockerfile` — builds the image from `nginx:alpine`.
- `index.html` — static page served by the container.
- `README.md` — these instructions.
