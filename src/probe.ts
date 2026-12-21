import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { JobStore } from './db.js';
import { signPayload } from './hmac.js';
import { createLogger } from './logger.js';
import { startStuwServer } from './server.js';
import type { StuwConfig } from './types.js';

export interface ProbeCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface ProbeResult {
  passed: boolean;
  checks: ProbeCheck[];
}

export async function runProbe(): Promise<ProbeResult> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stuw-probe-'));
  const secret = randomBytes(24).toString('hex');
  const checks: ProbeCheck[] = [];

  let webhookCount = 0;
  const mockWebhook = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      webhookCount += 1;
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  await new Promise<void>((resolve) => mockWebhook.listen(0, '127.0.0.1', () => resolve()));
  const whAddr = mockWebhook.address();
  const whPort = typeof whAddr === 'object' && whAddr ? whAddr.port : 0;

  const config: StuwConfig = {
    host: '127.0.0.1',
    port: 0,
    dbPath: path.join(dir, 'probe.sqlite'),
    artifactDir: path.join(dir, 'artifacts'),
    callbackBaseUrl: 'http://127.0.0.1:0',
    callbackSecretEnv: 'STUW_CALLBACK_SECRET',
    maxBodyBytes: 1_048_576,
    inlineLimitBytes: 16_384,
    leaseTtlMs: 300_000,
    jobTtlMs: 86_400_000,
    reaperIntervalMs: 60_000,
    syncWaitMs: 0,
    tools: [
      {
        name: 'probe_tool',
        description: 'Ephemeral probe tool',
        webhookUrl: `http://127.0.0.1:${whPort}/webhook`,
        inputSchema: { type: 'object', properties: { item: { type: 'string' } } },
      },
    ],
  };

  const store = new JobStore(config.dbPath);
  const running = await startStuwServer({
    config,
    store,
    callbackSecret: secret,
    logger: createLogger(process.stdout, true),
    disableReaperTimer: true,
  });

  try {
    // Check 1: Duplicate key dispatches exactly once
    const callBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'probe_tool',
        arguments: { item: 'alpha' },
        _meta: { operation_id: 'probe-op-1' },
      },
    });
    const [r1, r2] = await Promise.all([
      fetch(`${running.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: callBody,
      }).then((r) => r.json() as Promise<{ result: { content: Array<{ text: string }> } }>),
      fetch(`${running.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: callBody,
      }).then((r) => r.json() as Promise<{ result: { content: Array<{ text: string }> } }>),
    ]);
    await new Promise((r) => setTimeout(r, 120));

    const job1 = (JSON.parse(r1.result.content[0]!.text) as { job_id: string }).job_id;
    const job2 = (JSON.parse(r2.result.content[0]!.text) as { job_id: string }).job_id;
    const dedupPassed = webhookCount === 1 && job1 === job2;
    checks.push({
      name: 'duplicate_key_dispatches_once',
      passed: dedupPassed,
      detail: `webhookCount=${webhookCount}, sameJobId=${job1 === job2}`,
    });

    // Check 2: Conflicting payload returns -32009
    const conflictRes = await fetch(`${running.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'probe_tool',
          arguments: { item: 'beta' },
          _meta: { operation_id: 'probe-op-1' },
        },
      }),
    });
    const conflictJson = (await conflictRes.json()) as { error?: { code?: number; message?: string } };
    const conflictPassed =
      conflictJson.error?.code === -32009 &&
      conflictJson.error?.message === 'IDEMPOTENCY_PAYLOAD_CONFLICT' &&
      webhookCount === 1;
    checks.push({
      name: 'conflicting_payload_returns_minus_32009',
      passed: conflictPassed,
      detail: `code=${String(conflictJson.error?.code)}, webhookCount=${webhookCount}`,
    });

    // Check 3: Invalid HMAC returns 401; valid HMAC returns 200 + SUCCEEDED
    const badCb = await fetch(`${running.url}/internal/callback/${job1}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-stuw-signature': 'sha256=' + 'f'.repeat(64),
      },
      body: JSON.stringify({ status: 'SUCCEEDED', result: { ok: false } }),
    });

    const validPayload = JSON.stringify({ status: 'SUCCEEDED', result: { ok: true } });
    const goodCb = await fetch(`${running.url}/internal/callback/${job1}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-stuw-signature': signPayload(validPayload, secret),
      },
      body: validPayload,
    });
    const finalJob = store.getJobById(job1);
    const hmacPassed =
      badCb.status === 401 && goodCb.status === 200 && finalJob?.state === 'SUCCEEDED';
    checks.push({
      name: 'hmac_callback_enforcement',
      passed: hmacPassed,
      detail: `badStatus=${badCb.status}, goodStatus=${goodCb.status}, finalState=${String(finalJob?.state)}`,
    });
  } finally {
    await running.close();
    await new Promise<void>((resolve, reject) =>
      mockWebhook.close((err) => (err ? reject(err) : resolve()))
    );
    store.close();
    await rm(dir, { recursive: true, force: true });
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
}
