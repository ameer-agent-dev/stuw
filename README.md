![stuw](docs/banner.png)

# stuw

Lightweight async queue and idempotency sidecar for slow n8n MCP webhooks so 125s timeouts never double-run jobs.

MCP clients and reverse proxies often time out around 60–125 seconds when an n8n workflow runs longer than expected. When the client retries, a raw webhook triggers the workflow a second time and creates duplicate invoices, tickets, or emails. `stuw` sits in front of slow n8n webhooks, claims each idempotency key atomically in SQLite WAL, returns an immediate job handle, and accepts signed HMAC-SHA256 callbacks from n8n when the run finishes.

## Install

Requires Node.js >= 22.0.0.

```bash
git clone https://github.com/ameer-agent-dev/stuw.git
cd stuw
npm ci
npm run build
```

## Quick Start

Verify the sidecar locally without needing a live n8n instance:

```bash
node dist/cli.js probe
```

Sample output:

```text
[PASS] duplicate_key_dispatches_once: webhookCount=1, sameJobId=true
[PASS] conflicting_payload_returns_minus_32009: code=-32009, webhookCount=1
[PASS] hmac_callback_enforcement: badStatus=401, goodStatus=200, finalState=SUCCEEDED
```

Start the sidecar against a config file:

```bash
export STUW_CALLBACK_SECRET="replace-with-a-random-32-byte-secret"
node dist/cli.js serve --config stuw.example.yaml
```

## How it works

```mermaid
flowchart LR
  C["MCP Client"] -->|"POST /mcp"| S["stuw Sidecar"]
  S --> DB["SQLite WAL Atomic Claim"]
  DB -->|"same key: cached job_id"| C
  DB -->|"payload mismatch: -32009"| C
  DB -->|"new key: ACCEPTED (under 50ms)"| C
  DB -->|"dispatch once (async)"| N8N["n8n Webhook"]
  N8N -->|"POST /internal/callback/:jobId (HMAC-SHA256)"| CB["Callback Handler"]
  CB -->|"up to 16 KB"| INL["Inline Result (SQLite)"]
  CB -->|"over 16 KB"| ART["artifactDir Offload (SHA-256)"]
  DB -->|"lease expired"| RP["Lease Reaper (UNKNOWN_TIMEOUT)"]
```

1. An MCP client calls `POST /mcp` (`tools/call`) for a configured tool.
2. `stuw` derives `idempotency_key` in order: `params._meta.operation_id` -> `params.arguments.idempotency_key` -> `X-Idempotency-Key` header -> deterministic `sha256(toolName + ":" + canonicalJson(arguments))`.
3. `stuw` executes an atomic SQLite `INSERT ... ON CONFLICT(idempotency_key) DO NOTHING`:
   - Same key + same payload hash returns the existing job handle without dispatching again.
   - Same key + different payload hash returns JSON-RPC error `-32009` (`IDEMPOTENCY_PAYLOAD_CONFLICT`) and dispatches nothing.
   - New key generates a UUID4 `job_id`, fires one async POST to the n8n webhook with `X-Stuw-Signature: sha256=<hmac>`, and never auto-retries after dispatch.
4. When n8n finishes, it calls `POST /internal/callback/:jobId` signed with `X-Stuw-Signature`. Payloads larger than `inlineLimitBytes` (default 16 KB) are offloaded to `artifactDir` with SHA-256 verification and read in slices via `stuw_artifact_read`.
5. If a job exceeds `leaseTtlMs` without a callback, the lease reaper marks it `UNKNOWN_TIMEOUT` instead of replaying it. Operators inspect and resolve it explicitly:

```bash
node dist/cli.js inspect --db ./data/stuw.sqlite --state UNKNOWN_TIMEOUT
node dist/cli.js resolve --db ./data/stuw.sqlite --job-id <uuid> --state FAILED --note "Confirmed not executed in n8n"
```

## Built-in MCP Tools

- `stuw_job_status` — check state, attempt count, and timestamps for `job_id`.
- `stuw_job_result` — fetch inline result or offloaded artifact summary for `job_id`.
- `stuw_artifact_read` — read a byte slice (`offset`, `limit`) of an offloaded artifact.

## Deployment & TLS Notes

`stuw` binds to `127.0.0.1:8787` over plain HTTP by default and does not force HSTS headers or `Secure` cookies on local listeners. In production, terminate TLS at your reverse proxy (Caddy, Nginx, or Traefik) in front of `stuw` and keep `/internal/callback/:jobId` reachable only on your private Docker/VPC network alongside the HMAC secret.

Structured logs are emitted to stdout as JSON lines (`timestamp`, `event`, `jobId`, `state`) and never include raw request payloads or secrets.

## Scope and Limitations

- Single-node SQLite WAL persistence is designed for self-hosted n8n sidecar deployments, not multi-region active-active clustering.
- `stuw` intentionally refuses automatic retries after a webhook POST leaves the socket to guarantee at-most-once side-effect dispatch; operators reconcile `UNKNOWN_TIMEOUT` jobs with `stuw resolve`.

## License

Licensed under the [Apache-2.0](LICENSE) license.
