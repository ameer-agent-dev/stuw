import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { StuwConfig } from './types.js';

const ToolConfigSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  inputSchema: z.record(z.unknown()),
  outputSchema: z.record(z.unknown()).optional(),
  webhookUrl: z.string().url(),
  syncWaitMs: z.number().int().min(0).optional(),
  hashIgnoreFields: z.array(z.string()).optional(),
});

export const StuwConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(8787),
  dbPath: z.string().min(1),
  artifactDir: z.string().min(1),
  callbackBaseUrl: z.string().url(),
  callbackSecretEnv: z.string().min(1).default('STUW_CALLBACK_SECRET'),
  maxBodyBytes: z.number().int().positive().default(1048576),
  inlineLimitBytes: z.number().int().positive().default(16384),
  leaseTtlMs: z.number().int().positive().default(300000),
  jobTtlMs: z.number().int().positive().default(86400000),
  reaperIntervalMs: z.number().int().positive().default(15000),
  syncWaitMs: z.number().int().min(0).default(0),
  tools: z.array(ToolConfigSchema),
});

export async function loadConfig(configPath: string): Promise<StuwConfig> {
  const raw = await readFile(configPath, 'utf8');
  const parsed = parseYaml(raw);
  return StuwConfigSchema.parse(parsed);
}
