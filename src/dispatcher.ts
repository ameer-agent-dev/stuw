import { signPayload } from './hmac.js';
import type { ToolConfig } from './types.js';

export interface DispatchRequest {
  tool: ToolConfig;
  jobId: string;
  idempotencyKey: string;
  argumentsObj: Record<string, unknown>;
  callbackUrl: string;
  callbackSecret: string;
  timeoutMs?: number;
}

export async function dispatchWebhookOnce(req: DispatchRequest): Promise<void> {
  const body = JSON.stringify({
    job_id: req.jobId,
    idempotency_key: req.idempotencyKey,
    tool_name: req.tool.name,
    arguments: req.argumentsObj,
    callback_url: req.callbackUrl,
  });

  const signature = signPayload(body, req.callbackSecret);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? 15_000);

  try {
    // Exactly-once dispatch attempt: never auto-retry once bytes leave the socket.
    await fetch(req.tool.webhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-stuw-job-id': req.jobId,
        'x-idempotency-key': req.idempotencyKey,
        'x-stuw-callback-url': req.callbackUrl,
        'x-stuw-signature': signature,
      },
      body,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}
