# Orbit Cloud Browser

```text
.
├── .gitignore
├── README.md
├── package.json
├── package-lock.json
├── vite.config.js
├── server/
│   ├── access.js
│   ├── browser.js
│   ├── egress.js
│   └── index.js
├── test/
│   └── browser.test.js
└── web/
    ├── index.html
    └── src/
        ├── App.jsx
        ├── RemoteView.jsx
        ├── main.jsx
        ├── state.js
        └── styles.css
```

Orbit opens sites in real Chromium pages on a Node.js server. Chromium sends JPEG viewport frames over a same-origin WebSocket, and the React client forwards browser input. Frame embedding restrictions such as `X-Frame-Options` and CSP `frame-ancestors` do not apply to those top-level pages.

Each connection gets a dedicated Chromium context with shared cookies across its own tabs. The tabs retain their own navigation history, loading state, title, and favicon. Bookmarks, visited pages, pinned shortcuts, and preferences persist locally in the viewer. Remote tabs, cookies, and downloads live for the connected session.

## Run locally

Use Node.js 22.12+ within the 22.x line or Node.js 24+.

```sh
npm install
npx playwright install chromium
```

On Linux, if Chromium reports missing system libraries, install Playwright's platform dependencies with:

```sh
npx playwright install --with-deps chromium
```

Start the Chromium backend and the Vite frontend in separate terminals from the repository root:

```sh
npm run dev:server
```

```sh
npm run dev:web
```

Open `http://127.0.0.1:5173` on your own machine. Vite forwards browser traffic to the Node server on port 3001. Set `ORBIT_PORT` in both terminals if you need a different backend port.

You can select an installed Chromium binary with `ORBIT_CHROMIUM_EXECUTABLE=/path/to/chromium`. For testing in an isolated Linux workspace that cannot start Chromium's sandbox, a loopback-only development process can use `ORBIT_CHROMIUM_SANDBOX=0`. Production mode rejects that setting.

Orbit handles Ctrl/Cmd+T, W, L, and R when the host browser delivers those events. Hosts can reserve shortcuts for their own chrome. All four actions also have visible controls. Clipboard forwarding is plain text. If the viewer denies writing to the local clipboard, Orbit presents the text for manual copying.

## Verify

```sh
npm test
```

The suite builds the frontend, starts Orbit and a local fixture, and drives real Chromium instances. It checks streaming of a page that forbids framing, independent tab navigation, rejection of other local destinations, clipboard round trips, download retrieval, input forwarding from the React canvas, and bookmark persistence. To use system Chromium, prefix the command with `ORBIT_CHROMIUM_EXECUTABLE=/usr/bin/chromium`.

## Deploy privately

```sh
npm ci
npx playwright install --with-deps chromium
npm run build
export ORBIT_ORIGIN=https://orbit.example.com
export ORBIT_HOST=0.0.0.0
export ORBIT_PORT=3001
export ORBIT_ACCESS_TOKEN="$(openssl rand -hex 32)"
npm start
```

Set `ORBIT_ACCESS_TOKEN` through the host's secret store for a real deployment. Serve the exact `ORBIT_ORIGIN` through a TLS reverse proxy that upgrades `/ws` and supports long-lived streaming connections. Preserve the `Origin` header. The token login issues an HTTP-only, same-site cookie. `GET /api/health` reports engine readiness. Keep port 3001 private behind the reverse proxy.

Run the server as a non-root user on a host that supports the Chromium sandbox. Use workload isolation and outbound firewall rules that block infrastructure, private networks, and metadata endpoints independently of the application proxy. Set memory, CPU, and temporary-storage quotas on the worker. The shared access gate is for private use. A multi-tenant public service needs independent worker isolation, user accounts and quotas, and abuse controls.

The proxy accepts public HTTP/HTTPS destinations on ports 80 and 443. It resolves and validates destinations before making direct outbound connections. In an environment that requires a managed forward proxy, set `ORBIT_TRUST_PLATFORM_PROXY=1`, provide the trusted `HTTPS_PROXY`, and list the exact permitted hostnames in `ORBIT_PROXY_HOSTS`, including any required asset hosts. The upstream must enforce its own public-network routing rules. If the managed proxy intercepts TLS, install its trusted CA in the Chromium user's trust store. Orbit preserves Chromium's certificate checks.

`ORBIT_MAX_SESSIONS` defaults to four simultaneous connections, each with up to 15 tabs. Sessions close after 30 minutes without client actions or when their connection ends. Downloads available for retrieval expire after 15 minutes and are capped at 20 MB per file. Chromium can write temporary data before that size is known, so use a scratch-volume quota.

Orbit forwards visual frames and input. Remote audio, protected media, camera/microphone, and hardware-backed sign-in are outside this build. Sites can require a different client or challenge datacenter traffic, and public destinations remain subject to the deployment's outbound policy.
