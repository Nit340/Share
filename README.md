# InnoShare

## Run (one command)

```bash
sudo docker compose up -d
```

That's it. Docker builds everything inside the container.
No npm install. No external commands. No internet after first build.

## Access

```
http://YOUR_LAN_IP:3000
```

Find your IP:
```bash
hostname -I
```

## Commands

```bash
sudo docker compose up -d        # start
sudo docker compose down         # stop
sudo docker compose logs -f      # logs
sudo docker compose up -d --build  # rebuild
```

## Notes
- Chat history and user accounts survive restarts (stored in Docker volumes)
- Shared files are NOT persistent (cleared on restart, also auto-deleted after 24h)
- Auto-restarts on crash (restart: unless-stopped)
- Requires internet only for the very first build to pull debian:bookworm-slim
