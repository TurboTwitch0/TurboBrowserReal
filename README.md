# Orbit Cloud Browser

Orbit hosts its React viewer and Chromium engine separately. Vercel serves the static viewer. A Linux container runs Express, Playwright Chromium, WebSockets, and the outbound proxy. The browser connects directly from the viewer to the container's HTTPS and WSS endpoints.

| Set on | Variable | Value |
| --- | --- | --- |
| Vercel at build time | `VITE_API_URL` | Exact HTTPS origin of the engine, for example `https://engine.example.com`. Omit the trailing slash. |
| Vercel at build time | `VITE_WS_URL` | The same engine's WebSocket endpoint, for example `wss://engine.example.com/ws`. |
| Vercel, optional | `VITE_ENGINE_PENDING` | Set to `1` to publish the Hub before either engine endpoint is configured. Local tools remain available. Configure both endpoints and redeploy to enable browsing. |
| Container at runtime | `ORBIT_ORIGIN` | Exact HTTPS origin of the viewer, for example `https://universalbrowser.vercel.app`. Use the actual assigned host, without a trailing slash. |
| Container secret | `ORBIT_ACCESS_TOKEN` | Shared sign-in credential of at least 24 bytes. Generate a random value with `openssl rand -hex 32` and store it in the backend host's secret settings. |
| Container, optional | `PORT` or `ORBIT_PORT` | The ingress port. The image listens on all interfaces and defaults to 3001. `ORBIT_PORT` takes precedence. |
| Container, optional | `ORBIT_BACKEND_HOST` | The expected HTTP Host, including a non-default port if needed. Use only when the proxy preserves that value. |
| Container, optional | `ORBIT_MAX_SESSIONS` | Simultaneous sessions per process, from 1 to 16. Default 4. |
| Container, optional | `ORBIT_TRUST_PROXY_NETWORKS` | Exact trusted ingress IPs or CIDRs, comma-separated. By default the rate limiter uses the TCP peer and ignores forwarded IPs. |
| Container, optional | `ORBIT_DOWNLOAD_DIR` | An existing, writable scratch root, private to this worker's deployment. Defaults to the system temporary directory. |

Vite exposes these build settings to the viewer. Keep credentials in the container's secret store. Build the viewer again after changing either endpoint.

## Project files

```text
.
├── .dockerignore
├── .gitignore
├── Dockerfile
├── README.md
├── package.json
├── package-lock.json
├── render.yaml
├── vercel.json
├── vite.config.js
├── server/
│   ├── access.js
│   ├── browser.js
│   ├── egress.js
│   ├── index.js
│   ├── scratch.js
│   └── stream-budget.js
├── test/
│   ├── browser.test.js
│   ├── capture.test.js
│   ├── egress.test.js
│   ├── scratch.test.js
│   └── stream-budget.test.js
└── web/
    ├── index.html
    └── src/
        ├── App.jsx
        ├── RemoteView.jsx
        ├── api.js
        ├── main.jsx
        ├── state.js
        └── styles.css
```

## Run locally

Use Node.js 22.12+ on the 22.x line or Node.js 24+. From the repository root, run:

```sh
npm ci
npx playwright install chromium
```

On a new Linux host, `npx playwright install --with-deps chromium` also installs Chromium's system libraries. Start these commands in separate terminals:

```sh
npm run dev:server
```

```sh
npm run dev:web
```

Open `http://127.0.0.1:5173` locally. Vite forwards `/api` and `/ws` to the loopback engine on port 3001. If you change the port, set it for both commands. Without a packaged Playwright browser, you can set `ORBIT_CHROMIUM_EXECUTABLE` to a compatible Chromium executable. Tests may run without Chromium sandboxing inside an isolated development environment. Production checks both the process UID and the Chromium sandbox setting.

## Deploy the engine

The [Render Blueprint](https://render.com/deploy?repo=https://github.com/TurboTwitch0/TurboBrowserReal) configures one free web service, generates the access token in Render, and sets the viewer origin to `https://universalbrowser.vercel.app`. Change that origin if your viewer uses another domain. Use the HTTPS service URL that Render assigns for `VITE_API_URL`, and its `wss://` counterpart ending in `/ws` for `VITE_WS_URL`. Verify Chromium startup and navigation on the provisioned host.

Use the repository root as the Docker build context on Railway, Render, or Fly.io. Select a Linux worker with support for Chromium's unprivileged user namespaces and long-lived WebSocket upgrades. Configure the variables above, HTTPS ingress, health checks at `/api/health`, and process restart on failure. Start with one replica. The ticket store, downloads, browser processes and connection limits belong to that replica. Scaling out needs consistent routing for the API and WebSocket or shared session infrastructure.

The Dockerfile pins the Microsoft Playwright image to the browser package version and image digest. It runs Node as `pwuser` under Tini. The following host-side commands demonstrate the production launch with Docker's init flag, the Playwright seccomp profile, and a capped temporary filesystem. Supply the production origin and access token through your shell or secret manager first.

```sh
docker build -t orbit-browser .
curl -fsSL https://raw.githubusercontent.com/microsoft/playwright/v1.65.2/utils/docker/seccomp_profile.json -o orbit-seccomp.json
echo 'cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849  orbit-seccomp.json' | sha256sum -c -
docker run --rm --init --name orbit-engine \
  --security-opt seccomp=orbit-seccomp.json \
  --shm-size=256m --pids-limit=512 --memory=2g --cpus=2 \
  --tmpfs /tmp:rw,nosuid,nodev,size=384m,mode=1777 \
  -p 127.0.0.1:3001:3001 \
  -e ORBIT_ORIGIN -e ORBIT_ACCESS_TOKEN orbit-browser
```

For builds behind a private TLS inspection proxy, supply the organization's trusted PEM certificate bundle with Docker BuildKit. The package installation reads the secret only during that build step.

```sh
docker build --secret id=build_ca,src=/etc/ssl/certs/ca-certificates.crt -t orbit-browser .
```

Put TLS ingress in front of the published port. On a managed platform, expose the platform port via its HTTPS service and preserve the browser's Origin during WebSocket upgrades. Its kernel, seccomp configuration, and worker limits determine whether the Chromium sandbox can start. Run the sign-in and navigation checks below on the selected plan. The container includes init for platforms that do not expose a Docker `--init` switch.

Allow the worker to resolve public DNS names and connect directly to public TCP ports 80 and 443. On hosts that require an upstream HTTP proxy, the health check can pass while public navigation fails. Provide a network-level deny rule for private infrastructure and cloud metadata in addition to the application egress proxy. Give each worker its own capped temporary storage. On startup the worker reclaims abandoned download directories it can identify in its own PID namespace. Ephemeral storage handles container replacement. Kernel quotas bound in-flight downloads between application checks. Set `ORBIT_TRUST_PROXY_NETWORKS` only for the platform's verified ingress addresses, with a proxy that sanitizes forwarded headers. Without that setting, clients behind a shared proxy also share its rate limits.

## Deploy the viewer

In Vercel, import the repository with the repository root as the **Root Directory**. Set `VITE_API_URL` and `VITE_WS_URL` before deploying. The checked-in `vercel.json` runs `npm ci` and `npm run build:vercel`, then publishes `dist/`. The build validates both endpoints and restricts the viewer's connection policy to the configured hosts. Set the exact assigned Vercel origin on the backend. A preview URL requires its own matching worker configuration.

## How sessions work

- Searches open in the remote tab. If a search engine asks you to verify the cloud connection, **Open on my device** opens the original search in your own browser. On a narrow screen you can also find the labeled action in Quick Tools.
- The viewer reads `/api/config`, then sends the access token to `POST /api/login` over HTTPS. A successful response gives the viewer a signed one-hour bearer token held in memory. Reloading the viewer or signing out clears its in-memory credential.
- Opening or reconnecting a WebSocket requires a fresh ticket from `POST /api/session-ticket`. The ticket expires after 30 seconds and is consumed once. The browser offers `orbit.v1` and the ticket as WebSocket subprotocols. The server selects `orbit.v1`. Configure ingress logging to omit authorization and WebSocket subprotocol headers and login bodies.
- The proxy validates all DNS answers before opening a connection to a numeric public address. A redirect that opens a new connection goes through the same checks. A redirect within an existing HTTPS tunnel remains on its pinned peer. Browsing is limited to standard web ports 80 and 443. Production uses direct, validated egress. Chromium service workers are disabled so navigation interception remains effective.
- Chromium renders each tab at a device scale factor of 1. Large viewports fit within 1280 × 720. The viewer maps input back to the remote viewport when the image is scaled or letterboxed.
- The worker requests WebP from Chromium at quality 60. Older Chromium builds can supply JPEG for conversion to WebP in the worker. The stream targets up to 24 FPS. Under pressure it lowers quality as far as 55 and slows the cadence. When the socket already holds more than 65,536 outbound bytes, or five sent frames still await receipt from a feedback-capable viewer, the worker pauses video sends. Control messages can still pass. When the viewer catches up, native WebP capture resumes with the current viewport. The status indicator reports application round-trip time and painted FPS. An unchanged page can show zero FPS.
- A transient disconnect triggers retries with exponential backoff and jitter. A new socket creates a fresh remote Chromium context. Bookmarks, history, shortcuts, settings, and open local tools survive reconnection. Remote tabs, page logins and downloads end with their context. An idle session requires an explicit reconnect.
- Limits include 15 tabs per context, a 30-minute inactivity timeout and 64 KiB incoming messages. The engine limits sign-ins, ticket issuance, upgrades and messages per IP. Each session can retain eight downloads totalling 40 MiB, with a 20 MiB limit per completed file and a 15-minute retrieval window. Retrieval requires the owning session's bearer.
- Remote audio, protected media, cameras and hardware-backed sign-in remain outside this viewport stream. Host browsers may reserve keyboard shortcuts. Remote page accessibility is limited by the canvas-based viewer.

## Verification checklist

1. Run `npm test`. The tests exercise a real Chromium renderer, valid WebP frames and decoded canvas pixels, remote input, clipboard, downloads, direct and redirected local-destination blocking, reconnect with bookmark persistence, exact CORS origins, Host validation, one-use WebSocket tickets, idle expiry and cleanup after a killed worker. To use system Chromium, run `ORBIT_CHROMIUM_EXECUTABLE=/usr/bin/chromium npm test`.
2. With both Vite endpoint variables set, run `npm run build:vercel`. Check that `dist/index.html` contains the intended HTTPS and WSS hosts. Repeat without the variables to confirm a misconfigured deployment fails to build.
3. Start the container, request `GET /api/health`, and verify `{"ready":true}`. Sign in from the configured viewer, navigate to a permitted public HTTPS site, and confirm a rendered frame. Health alone does not exercise a renderer.
4. On the deployed origins, confirm that sign-in and downloads work with third-party cookies disabled. Briefly interrupt the WebSocket, restore connectivity and open a saved bookmark. Check the displayed connection status, round-trip latency and FPS while interacting with the page.
5. To measure streaming on your own connection, sign in, open Chrome DevTools → Network → WS → `/ws` → Messages, and scroll a static page. Compare the lengths and timestamps of the incoming binary frames during scrolling and after the last visible change. The round-trip indicator measures the direct connection between the viewer and the worker. Server processing and network travel both contribute to the delay before a changed frame appears.
6. On a touch device, tap a link, swipe to scroll, and use the keyboard button to type into a focused remote input. Confirm swipe gestures do not also activate links.
