export type JobState = 'CLAIMED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN_TIMEOUT';

export interface ToolConfig {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  webhookUrl: string;
  syncWaitMs?: number;
  hashIgnoreFields?: string[];
}

export interface StuwConfig {
  host: string;
  port: number;
  dbPath: string;
  artifactDir: string;
  callbackBaseUrl: string;
  callbackSecretEnv: string;
  maxBodyBytes: number;
  inlineLimitBytes: number;
  leaseTtlMs: number;
  jobTtlMs: number;
  reaperIntervalMs: number;
  syncWaitMs: number;
  tools: ToolConfig[];
}

export interface JobRecord {
  idempotency_key: string;
  job_id: string;
  tool_name: string;
  input_hash: string;
  state: JobState;
  result_inline: string | null;
  artifact_uri: string | null;
  artifact_sha256: string | null;
  output_preview: string | null;
  error_message: string | null;
  attempt_count: number;
  lease_expires_at: number;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export type ClaimResult =
  | { outcome: 'CLAIMED'; job: JobRecord }
  | { outcome: 'DUPLICATE'; job: JobRecord }
  | { outcome: 'CONFLICT'; idempotency_key: string; existingJobId: string };
