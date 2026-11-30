# llmvitals

A single-file, browser-based monitoring dashboard for a locally running
`llama-server` (llama.cpp). Open the page, point it at your server, and
watch live generation speed, slot activity, request history, all-time
workload stats — and, when a local hardware monitor is running, GPU/CPU/
RAM/disk health.

One HTML file. No framework, no build step, no dependencies: the page is
deployed as-is to any static host and runs entirely in your browser.

## Quick start

1. Run llama.cpp's server with the required flags:

   ```bash
   llama-server -m model.gguf --metrics --slots --parallel 4
   # optional, for prompt/generated text in slot debug:
   #   --slots-debug 1
   ```

   - `--metrics` — the Prometheus `/metrics` endpoint the dashboard
     parses for all server stats.
   - `--slots` — the `/slots` endpoint that drives the per-slot cards
     (live tok/s, progress, context usage, per-request params) and the
     completed-request log.
   - `--parallel N` — the slot count you expect to see.

2. Serve `index.html` from any static host (a home server, GitHub Pages,
   `python -m http.server`, ...) or open the file directly. The intended
   home is **https://vitals.rylander.net**.

3. Open the page in your browser. The server defaults to
   `http://localhost:8080` — because the page runs in *your* browser,
   `localhost` resolves to *your* machine, so a locally served page talks
   to the local server with zero configuration. Otherwise set the server
   in the settings bar (below).

## Configuration

### URL parameters

| Param    | Meaning                            | Default                  |
|----------|------------------------------------|--------------------------|
| `server` | base URL of the llama-server       | `http://localhost:8080`  |
| `hw`     | base URL of the hardware monitor   | `http://localhost:8083`  |
| `poll`   | poll interval in milliseconds      | `1000`                   |

Example:
`https://vitals.rylander.net/?server=http://192.168.1.10:8080&poll=500`

### Settings bar

The page has a small settings bar (server / hw / poll) under the header.
It is the primary configuration UX for a hosted page:

- **Save applies immediately** — the next fetches go to the new server,
  and the polling intervals restart at the new cadence.
- **Values persist** to `localStorage` (key `llmvitals.config`), so your
  next visit starts with the same configuration.
- **Precedence:** URL param > `localStorage` > default, decided per
  value. A URL param on a shared link therefore overrides the stored
  value for that visit; invalid values (at any level) are ignored and
  fall through to the next level.

## Deployment

`index.html` is a static file with no build step and no server-side
component — any static web host works. The page never proxies or tunnels:
it talks **directly** from the visitor's browser to the visitor's local
machine, so a single shared URL works for every user.

## CORS and mixed content

- llama-server's CORS default is `*`, so a hosted page can read
  `/metrics`, `/slots`, and the rest by default. **Exception:** with MCP/
  tools enabled the CORS policy narrows to `localhost` only — a hosted
  (non-local) page will then be blocked.
- An **HTTPS-hosted** page may still fetch `http://localhost` (loopback
  is treated as secure), but fetches to a **LAN IP**
  (`http://192.168.x.x`) may be blocked as mixed content and/or trigger
  Chrome's Local Network Access prompt — llama.cpp does not send
  `Access-Control-Allow-Private-Network`. Hosting the page over plain
  `http` on the LAN sidesteps this entirely.

## Hardware section

The GPU/CPU/RAM/disk section is powered by a small local hardware monitor
app that serves a JSON `/hw` endpoint (default
`http://localhost:8083/hw`). The dashboard auto-detects it: the section
stays hidden (the "hardware: not detected" pill remains in the header)
until `/hw` responds, and hides again after 3 consecutive failures.

The **`llmvitals-hw` app is forthcoming** — until it is released there
is nothing to download (the placeholder link in the header points at the
release page). Point `?hw=` or the settings bar at any server that
implements the same JSON contract to see the section with your own
sensors.

## Development

```bash
npm install        # devDependencies only: jsdom, eslint
npm test           # lint first, then node --test test/
npm run mock-server  # standalone mock llama-server on :8080 (LLMVITALS_MOCK_PORT)
```

The repository is operated on three pillars — intent, tests, and
implementation — described in [`AGENTS.md`](AGENTS.md); see
[`INTENTS.md`](INTENTS.md) for the intent index.
