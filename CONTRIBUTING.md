# Contributing to stuw

Thanks for helping keep async n8n MCP webhooks idempotent.

## Local Setup

Requires Node.js >= 22.0.0.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

## Development Workflow

We follow test-driven development for every database transaction, HMAC check, endpoint, artifact handler, and reaper transition:

1. Write a failing test in `test/` asserting the target behavior.
2. Implement the minimal fix in `src/`.
3. Run the full suite before opening a PR:
   ```bash
   npm run typecheck && npm run build && npm test
   ```

## Pull Request Checklist

- All tests run offline against ephemeral `127.0.0.1` servers (`port: 0`).
- Zero skipped tests, zero TypeScript suppressions, zero warnings.
- HMAC verification uses `crypto.timingSafeEqual` over equal-length buffers.
- Structured logs emit zero raw request payloads or callback secrets.
