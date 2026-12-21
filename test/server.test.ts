import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { JobStore } from '../src/db.js';
import { signPayload } from '../src/hmac.js';
import { createLogger } from '../src/logger.js';
import { startStuwServer } from '../src/server.js';
import type { StuwConfig } from '../src/types.js';

interface WebhookCall {
  body: Record<string, unknown>;
  headers: http.IncomingHttpHeaders;
}

async function startMockWebhook(
  onCall?: (call: WebhookCall) => void
): Promise<{ url: string; calls: WebhookCall[]; close: () => Promise<void> }> {
  const calls: WebhookCall[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const entry = { body, headers: req.headers };
      calls.push(entry);
      onCall?.(entry);
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/webhook`,
    calls,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function makeConfig(dir: string, webhookUrl: string, syncWebhookUrl: string): StuwConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dbPath: path.join(dir, 'stuw.sqlite'),
    artifactDir: path.join(dir, 'artifacts'),
    callbackBaseUrl: 'http://127.0.0.1:0',
    callbackSecretEnv: 'STUW_CALLBACK_SECRET',
    maxBodyBytes: 4096,
    inlineLimitBytes: 16384,
    leaseTtlMs: 300_000,
    jobTtlMs: 86_400_000,
    reaperIntervalMs: 60_000,
    syncWaitMs: 0,
    tools: [
      {
        name: 'slow_job',
        description: 'Slow async n8n workflow',
        webhookUrl,
        inputSchema: { type: 'object', properties: { account: { type: 'string' } } },
        outputSchema: { type: 'object', properties: { summary: { type: 'string' } } },
        hashIgnoreFields: ['traceId'],
      },
      {
        name: 'fast_job',
        description: 'Quick workflow with syncWaitMs fast-path',
        webhookUrl: syncWebhookUrl,
        syncWaitMs: 2000,
        inputSchema: { type: 'object', properties: { account: { type: 'string' } } },
      },
    ],
  };
}

describe('stuw HTTP and MCP server', () => {
  it('deduplicates 10 concurrent calls, rejects payload conflict (-32009), verifies HMAC callback, enforces 413, and supports syncWaitMs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stuw-srv-'));
    const secret = 'test-callback-secret-xyz';
    const logStream = new PassThrough();
    let logOutput = '';
    logStream.on('data', (chunk: Buffer) => {
      logOutput += chunk.toString('utf8');
    });

    const slowWebhook = await startMockWebhook();
    let stuwUrl = '';
    const fastWebhook = await startMockWebhook((call) => {
      const callbackUrl = String(call.body.callback_url);
      const bodyStr = JSON.stringify({ status: 'SUCCEEDED', result: { fast: true } });
      const sig = signPayload(bodyStr, secret);
      void fetch(callbackUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-stuw-signature': sig,
        },
        body: bodyStr,
      });
    });

    const config = makeConfig(dir, slowWebhook.url, fastWebhook.url);
    const store = new JobStore(config.dbPath);
    const running = await startStuwServer({
      config,
      store,
      callbackSecret: secret,
      logger: createLogger(logStream, false),
      disableReaperTimer: true,
    });
    stuwUrl = running.url;

    try {
      // 1. /healthz
      const healthRes = await fetch(`${stuwUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { status: 'ok' });

      // 2. initialize + tools/list
      const initRes = await fetch(`${stuwUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      const initJson = (await initRes.json()) as {
        result: { protocolVersion: string; serverInfo: { name: string } };
      };
      assert.equal(initJson.result.protocolVersion, '2025-03-26');
      assert.equal(initJson.result.serverInfo.name, 'stuw');

      const listRes = await fetch(`${stuwUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      const toolNames = listJson.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes('slow_job'));
      assert.ok(toolNames.includes('stuw_job_status'));
      assert.ok(toolNames.includes('stuw_job_result'));
      assert.ok(toolNames.includes('stuw_artifact_read'));

      // 3. 10 concurrent duplicate tools/call requests -> exactly 1 downstream POST
      const concurrent = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          fetch(`${stuwUrl}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 100 + idx,
              method: 'tools/call',
              params: {
                name: 'slow_job',
                arguments: { account: 'acct-42', traceId: `req-${idx}` },
                _meta: { operation_id: 'dup-op-001' },
              },
            }),
          }).then((r) => r.json() as Promise<{ result: { content: Array<{ text: string }> } }>)
        )
      );

      // Give async fire-and-forget dispatch a short moment to land on local 127.0.0.1 webhook
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(slowWebhook.calls.length, 1);
      const jobIds = new Set(
        concurrent.map((resp) => {
          const parsed = JSON.parse(resp.result.content[0]!.text) as { job_id: string };
          return parsed.job_id;
        })
      );
      assert.equal(jobIds.size, 1);
      const jobId = [...jobIds][0]!;

      // 4. Same idempotency key + mutated payload -> JSON-RPC -32009 and still 1 downstream POST
      const conflictRes = await fetch(`${stuwUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 200,
          method: 'tools/call',
          params: {
            name: 'slow_job',
            arguments: { account: 'acct-999' },
            _meta: { operation_id: 'dup-op-001' },
          },
        }),
      });
      const conflictJson = (await conflictRes.json()) as { error: { code: number; message: string } };
      assert.equal(conflictJson.error.code, -32009);
      assert.equal(conflictJson.error.message, 'IDEMPOTENCY_PAYLOAD_CONFLICT');
      assert.equal(slowWebhook.calls.length, 1);

      // 5. Invalid HMAC callback -> 401 and job stays RUNNING
      const badCb = await fetch(`${stuwUrl}/internal/callback/${jobId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-stuw-signature': 'sha256=' + '0'.repeat(64),
        },
        body: JSON.stringify({ status: 'SUCCEEDED', result: { summary: 'forged' } }),
      });
      assert.equal(badCb.status, 401);
      assert.equal(store.getJobById(jobId)?.state, 'RUNNING');

      // 6. Valid HMAC callback -> 200 and stuw_job_result returns result
      const cbPayload = JSON.stringify({ status: 'SUCCEEDED', result: { summary: 'done-ok' } });
      const goodCb = await fetch(`${stuwUrl}/internal/callback/${jobId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-stuw-signature': signPayload(cbPayload, secret),
        },
        body: cbPayload,
      });
      assert.equal(goodCb.status, 200);

      const resCall = await fetch(`${stuwUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 201,
          method: 'tools/call',
          params: { name: 'stuw_job_result', arguments: { job_id: jobId } },
        }),
      });
      const resJson = (await resCall.json()) as { result: { content: Array<{ text: string }> } };
      const jobResult = JSON.parse(resJson.result.content[0]!.text) as {
        state: string;
        result: { summary: string };
      };
      assert.equal(jobResult.state, 'SUCCEEDED');
      assert.equal(jobResult.result.summary, 'done-ok');

      // 7. Body > maxBodyBytes -> HTTP 413
      const hugeRes = await fetch(`${stuwUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 202,
          method: 'tools/call',
          params: { name: 'slow_job', arguments: { pad: 'z'.repeat(6000) } },
        }),
      });
      assert.equal(hugeRes.status, 413);

      // 8. syncWaitMs fast-path returns terminal result inline when callback arrives quickly
      const fastRes = await fetch(`${stuwUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 203,
          method: 'tools/call',
          params: {
            name: 'fast_job',
            arguments: { account: 'fast-1' },
            _meta: { operation_id: 'fast-op-1' },
          },
        }),
      });
      const fastJson = (await fastRes.json()) as { result: { content: Array<{ text: string }> } };
      const fastBody = JSON.parse(fastJson.result.content[0]!.text) as {
        status: string;
        state: string;
        result: { fast: boolean };
      };
      assert.equal(fastBody.state, 'SUCCEEDED');
      assert.equal(fastBody.result.fast, true);

      // 9. Sanitized logs contain zero raw payload or secret
      assert.ok(!logOutput.includes('acct-42'));
      assert.ok(!logOutput.includes(secret));
      assert.ok(!logOutput.includes('done-ok'));
    } finally {
      await running.close();
      await slowWebhook.close();
      await fastWebhook.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
