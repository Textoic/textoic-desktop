# Running Textoic Desktop in Docker

The container runs the app from the code on disk and rebuilds it when you save. It needs Docker Desktop, and these checkouts next to this repo: `../artisan`, `../enlint`, `../enlint-lsp` and `../deepresearch`.

```sh
docker compose up -d --build
```

- App: http://localhost:4757
- Control page: http://localhost:4758. It shows the state, the build log, and three buttons: restart the server, rebuild everything, and reinstall all dependencies then rebuild.

Change the ports with `TEXTOIC_PORT` and `TEXTOIC_CONTROL_PORT` (for example in a `.env` file next to `compose.yaml`).

## What happens on a change

`docker/supervisor.mjs` checks the source folders every 1.5 seconds (`POLL_SECONDS`).

| You change | It rebuilds |
| --- | --- |
| `packages/web` | web |
| `packages/server` | server, web |
| `packages/core` | core, server, web |
| `../artisan` | artisan, enlint, enlint-lsp, then the whole app |
| `../enlint` | enlint, enlint-lsp, then the whole app |
| `../enlint-lsp` or `../deepresearch` | that library, then the whole app |
| a `package.json` or lockfile | reinstalls that repo first |

Then it restarts the server. Reload the browser tab to see the change. If a build fails, the old server keeps running and the control page shows the error.

## Things to know

- The container uses the sibling library checkouts, not the npm releases in `pnpm-lock.yaml`.
- It shares the `data` folder with `pnpm start`. Do not run both at the same time.
- Inside the container, `127.0.0.1:11434` (Ollama) and `127.0.0.1:8080` (SearXNG) forward to the same ports on your machine, so the saved settings work unchanged.
- **Open File** sees only your Documents folder (`C:\Users\<you>\Documents`), mounted at `/files/Documents`. Set `TEXTOIC_FILES_HOST` in a `.env` file to mount another folder instead. Paths in the app read `/files/Documents/...`; that is the same file as `Documents\...` on Windows.
- `restart: unless-stopped` brings the container back after a crash or a reboot, as long as Docker Desktop starts when you log in.
- `docker compose logs -f` shows the same log as the control page. `docker compose down -v` removes the container and its `node_modules` volumes.
