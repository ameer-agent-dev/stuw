import http from 'node:http';
import { z } from 'zod';
import {
  ArtifactSecurityError,
  readArtifactSlice,
  storeResultPayload,
} from './artifacts.js';
import { canonicalJson, sha256Hex, stripIgnoredFields } from './canonical-json.js';
import type { JobStore } from './db.js';
import { dispatchWebhookOnce } from './dispatcher.js';
import { verifySignature } from './hmac.js';
import { createLogger, type AuditLogger } from './logger.js';
import { reapExpiredJobs } from './reaper.js';
import type { JobRecord, StuwConfig, ToolConfig } from './types.js';

const SERVER_VERSION = '0.1.0';
const MCP_PROTOCOL_VERSION = '2025-03-26';

class BodyTooLargeError extends Error {
  constructor() {
    super('Request body exceeds maxBodyBytes');
    this.name = 'BodyTooLargeError';
  }
}

const CallbackBodySchema = z.object({
  status: z.enum(['SUCCEEDED', 'FAILED']),
  result: z.unknown().optional(),
  error: z.string().optional(),
});

const BUILTIN_TOOLS = [
  {
    name: 'stuw_job_status',
    description: 'Check the current state and timestamps of an async stuw job.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'stuw_job_result',
    description: 'Fetch the inline result or offloaded artifact metadata for a completed stuw job.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'stuw_artifact_read',
    description: 'Read a byte slice from an offloaded job artifact.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1 },
      },
      required: ['job_id'],
    },
  },
];

export interface RunningStuwServer {
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

function readRawBody(req: http.IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        settled = true;
        reject(new BodyTooLargeError());
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
  data?: unknown
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function mcpTextContent(payload: unknown): Record<string, unknown> {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
  };
}

function formatJobResultPayload(job: JobRecord): Record<string, unknown> {
  let parsedInline: unknown = null;
  if (job.result_inline !== null) {
    try {
      parsedInline = JSON.parse(job.result_inline);
    } catch {
      parsedInline = job.result_inline;
    }
  }
  return {
    job_id: job.job_id,
    state: job.state,
    result: parsedInline,
    artifact_uri: job.artifact_uri,
    artifact_sha256: job.artifact_sha256,
    output_preview: job.output_preview ? JSON.parse(job.output_preview) : null,
    error_message: job.error_message,
  };
}

function resolveIdempotencyKey(
  tool: ToolConfig,
  params: Record<string, unknown>,
  argsObj: Record<string, unknown>,
  headers: http.IncomingHttpHeaders
): string {
  const meta =
    params._meta && typeof params._meta === 'object'
      ? (params._meta as Record<string, unknown>)
      : undefined;
  if (typeof meta?.operation_id === 'string' && meta.operation_id.trim() !== '') {
    return meta.operation_id.trim();
  }
  if (typeof argsObj.idempotency_key === 'string' && argsObj.idempotency_key.trim() !== '') {
    return argsObj.idempotency_key.trim();
  }
  const headerVal = headers['x-idempotency-key'];
  const headerStr = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof headerStr === 'string' && headerStr.trim() !== '') {
    return headerStr.trim();
  }
  const normalized = stripIgnoredFields(argsObj, tool.hashIgnoreFields);
  return sha256Hex(`${tool.name}:${canonicalJson(normalized)}`);
}

export async function startStuwServer(options: {
  config: StuwConfig;
  store: JobStore;
  callbackSecret: string;
  logger?: AuditLogger;
  disableReaperTimer?: boolean;
}): Promise<RunningStuwServer> {
  const { config, store, callbackSecret } = options;
  const logger = options.logger ?? createLogger();
  const toolMap = new Map<string, ToolConfig>(config.tools.map((t) => [t.name, t]));
  const completionWaiters = new Map<string, Set<(job: JobRecord) => void>>();

  let boundPort = config.port;

  function effectiveCallbackBaseUrl(): string {
    const raw = config.callbackBaseUrl.replace(/\/+$/, '');
    if (raw.endsWith(':0')) {
      return raw.slice(0, -2) + `:${boundPort}`;
    }
    return raw;
  }

  function waitForJobCompletion(jobId: string, timeoutMs: number): Promise<JobRecord | null> {
    const existing = store.getJobById(jobId);
    if (existing && (existing.state === 'SUCCEEDED' || existing.state === 'FAILED')) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve) => {
      let settled = false;
      const onDone = (job: JobRecord): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        completionWaiters.get(jobId)?.delete(onDone);
        resolve(job);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        completionWaiters.get(jobId)?.delete(onDone);
        resolve(null);
      }, timeoutMs);

      let set = completionWaiters.get(jobId);
      if (!set) {
        set = new Set();
        completionWaiters.set(jobId, set);
      }
      set.add(onDone);
    });
  }

  function notifyJobCompleted(job: JobRecord): void {
    const set = completionWaiters.get(job.job_id);
    if (!set) return;
    for (const cb of [...set]) {
      cb(job);
    }
    completionWaiters.delete(job.job_id);
  }

  async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req, config.maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: 'Payload Too Large' });
        return;
      }
      sendJson(res, 400, { error: 'Bad Request' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      sendJson(res, 200, jsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 200, jsonRpcError(null, -32600, 'Invalid Request'));
      return;
    }

    const rpc = parsed as Record<string, unknown>;
    const id = rpc.id;
    if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      sendJson(res, 200, jsonRpcError(id, -32600, 'Invalid Request'));
      return;
    }

    const method = rpc.method;

    if (method === 'initialize') {
      sendJson(
        res,
        200,
        jsonRpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: { name: 'stuw', version: SERVER_VERSION },
          capabilities: { tools: {} },
        })
      );
      return;
    }

    if (method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'tools/list') {
      const configured = config.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
      }));
      sendJson(res, 200, jsonRpcResult(id, { tools: [...configured, ...BUILTIN_TOOLS] }));
      return;
    }

    if (method !== 'tools/call') {
      sendJson(res, 200, jsonRpcError(id, -32601, `Method not found: ${method}`));
      return;
    }

    const params =
      rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : null;
    if (!params || typeof params.name !== 'string') {
      sendJson(res, 200, jsonRpcError(id, -32602, 'Invalid params: tool name is required'));
      return;
    }

    const toolName = params.name;
    const argsObj =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    // Built-in tools
    if (toolName === 'stuw_job_status') {
      const jobId = typeof argsObj.job_id === 'string' ? argsObj.job_id : '';
      const job = store.getJobById(jobId);
      if (!job) {
        sendJson(res, 200, jsonRpcError(id, -32602, `Job not found: ${jobId}`));
        return;
      }
      sendJson(
        res,
        200,
        jsonRpcResult(
          id,
          mcpTextContent({
            job_id: job.job_id,
            tool_name: job.tool_name,
            state: job.state,
            attempt_count: job.attempt_count,
            created_at: job.created_at,
            updated_at: job.updated_at,
            lease_expires_at: job.lease_expires_at,
            expires_at: job.expires_at,
            error_message: job.error_message,
          })
        )
      );
      return;
    }

    if (toolName === 'stuw_job_result') {
      const jobId = typeof argsObj.job_id === 'string' ? argsObj.job_id : '';
      const job = store.getJobById(jobId);
      if (!job) {
        sendJson(res, 200, jsonRpcError(id, -32602, `Job not found: ${jobId}`));
        return;
      }
      sendJson(res, 200, jsonRpcResult(id, mcpTextContent(formatJobResultPayload(job))));
      return;
    }

    if (toolName === 'stuw_artifact_read') {
      const jobId = typeof argsObj.job_id === 'string' ? argsObj.job_id : '';
      const offset = typeof argsObj.offset === 'number' ? argsObj.offset : 0;
      const limit = typeof argsObj.limit === 'number' ? argsObj.limit : 16384;
      try {
        const slice = await readArtifactSlice(config.artifactDir, jobId, offset, limit);
        sendJson(res, 200, jsonRpcResult(id, mcpTextContent(slice)));
      } catch (err) {
        const msg =
          err instanceof ArtifactSecurityError
            ? err.message
            : `Unable to read artifact for job ${jobId}`;
        sendJson(res, 200, jsonRpcError(id, -32602, msg));
      }
      return;
    }

    const tool = toolMap.get(toolName);
    if (!tool) {
      sendJson(res, 200, jsonRpcError(id, -32602, `Unknown tool: ${toolName}`));
      return;
    }

    const idempotencyKey = resolveIdempotencyKey(tool, params, argsObj, req.headers);
    const normalizedArgs = stripIgnoredFields(argsObj, tool.hashIgnoreFields);
    const inputHash = sha256Hex(canonicalJson(normalizedArgs));
    const nowMs = Date.now();

    const claim = store.claimJob({
      idempotencyKey,
      toolName: tool.name,
      inputHash,
      nowMs,
      leaseTtlMs: config.leaseTtlMs,
      jobTtlMs: config.jobTtlMs,
    });

    if (claim.outcome === 'CONFLICT') {
      logger.log('idempotency_payload_conflict', claim.existingJobId, null);
      sendJson(
        res,
        200,
        jsonRpcError(id, -32009, 'IDEMPOTENCY_PAYLOAD_CONFLICT', {
          idempotency_key: claim.idempotency_key,
        })
      );
      return;
    }

    if (claim.outcome === 'DUPLICATE') {
      logger.log('job_deduplicated', claim.job.job_id, claim.job.state);
      const dupPayload =
        claim.job.state === 'SUCCEEDED' || claim.job.state === 'FAILED'
          ? { status: claim.job.state, ...formatJobResultPayload(claim.job) }
          : {
              status: 'ACCEPTED',
              job_id: claim.job.job_id,
              state: claim.job.state,
              poll_tool: 'stuw_job_status',
              outputSchema: tool.outputSchema ?? null,
            };
      sendJson(res, 200, jsonRpcResult(id, mcpTextContent(dupPayload)));
      return;
    }

    // Newly CLAIMED: transition to RUNNING on dispatch and fire exactly one async POST
    const job = claim.job;
    logger.log('job_claimed', job.job_id, 'CLAIMED');
    store.markRunning(job.job_id, Date.now());
    logger.log('job_dispatched', job.job_id, 'RUNNING');

    const callbackUrl = `${effectiveCallbackBaseUrl()}/internal/callback/${job.job_id}`;
    const waitMs = tool.syncWaitMs ?? config.syncWaitMs;

    const dispatchPromise = dispatchWebhookOnce({
      tool,
      jobId: job.job_id,
      idempotencyKey,
      argumentsObj: argsObj,
      callbackUrl,
      callbackSecret,
    }).catch(() => {
      // Never auto-retry once bytes may have left the socket; reaper handles lease expiry.
      logger.log('job_dispatch_transport_error', job.job_id, 'RUNNING');
    });
    void dispatchPromise;

    if (waitMs > 0) {
      const finished = await waitForJobCompletion(job.job_id, waitMs);
      if (finished) {
        sendJson(
          res,
          200,
          jsonRpcResult(
            id,
            mcpTextContent({
              status: finished.state,
              ...formatJobResultPayload(finished),
            })
          )
        );
        return;
      }
    }

    sendJson(
      res,
      200,
      jsonRpcResult(
        id,
        mcpTextContent({
          status: 'ACCEPTED',
          job_id: job.job_id,
          state: 'RUNNING',
          poll_tool: 'stuw_job_status',
          outputSchema: tool.outputSchema ?? null,
        })
      )
    );
  }

  async function handleCallback(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    jobId: string
  ): Promise<void> {
    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req, config.maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: 'Payload Too Large' });
        return;
      }
      sendJson(res, 400, { error: 'Bad Request' });
      return;
    }

    const sigHeader = Array.isArray(req.headers['x-stuw-signature'])
      ? req.headers['x-stuw-signature'][0]
      : req.headers['x-stuw-signature'];

    if (!verifySignature(rawBody, sigHeader, callbackSecret)) {
      logger.log('callback_signature_rejected', jobId, null);
      sendJson(res, 401, { error: 'Invalid or missing X-Stuw-Signature' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      sendJson(res, 400, { error: 'Malformed JSON body' });
      return;
    }

    const validation = CallbackBodySchema.safeParse(parsed);
    if (!validation.success) {
      sendJson(res, 400, { error: 'Invalid callback body schema' });
      return;
    }

    const existing = store.getJobById(jobId);
    if (!existing) {
      sendJson(res, 404, { error: 'Job not found' });
      return;
    }

    const body = validation.data;
    const nowMs = Date.now();

    if (body.status === 'SUCCEEDED') {
      const stored = await storeResultPayload(
        config.artifactDir,
        jobId,
        body.result,
        config.inlineLimitBytes
      );
      store.completeJob({
        jobId,
        state: 'SUCCEEDED',
        resultInline: stored.resultInline,
        artifactUri: stored.artifactUri,
        artifactSha256: stored.artifactSha256,
        outputPreview: stored.outputPreview,
        errorMessage: null,
        nowMs,
      });
    } else {
      store.completeJob({
        jobId,
        state: 'FAILED',
        resultInline: null,
        artifactUri: null,
        artifactSha256: null,
        outputPreview: null,
        errorMessage: body.error ?? 'Workflow reported failure',
        nowMs,
      });
    }

    const updated = store.getJobById(jobId);
    if (updated) {
      logger.log('callback_completed', updated.job_id, updated.state);
      notifyJobCompleted(updated);
    }

    sendJson(res, 200, { ok: true, job_id: jobId, state: body.status });
  }

  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

    if (method === 'GET' && reqUrl.pathname === '/healthz') {
      if (store.checkHealth()) {
        sendJson(res, 200, { status: 'ok' });
      } else {
        sendJson(res, 503, { status: 'error' });
      }
      return;
    }

    if (method === 'POST' && reqUrl.pathname === '/mcp') {
      void handleMcp(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'Internal Server Error' });
        }
      });
      return;
    }

    const cbMatch = /^\/internal\/callback\/([^/]+)$/.exec(reqUrl.pathname);
    if (method === 'POST' && cbMatch) {
      const jobId = decodeURIComponent(cbMatch[1]!);
      void handleCallback(req, res, jobId).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'Internal Server Error' });
        }
      });
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  boundPort = typeof address === 'object' && address ? address.port : config.port;
  const url = `http://${config.host}:${boundPort}`;

  let reaperTimer: NodeJS.Timeout | null = null;
  if (!options.disableReaperTimer) {
    reaperTimer = setInterval(() => {
      void reapExpiredJobs(store, config.artifactDir, Date.now(), logger);
    }, config.reaperIntervalMs);
    reaperTimer.unref();
  }

  return {
    server,
    port: boundPort,
    url,
    close: async () => {
      if (reaperTimer) {
        clearInterval(reaperTimer);
        reaperTimer = null;
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
