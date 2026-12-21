import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { ClaimResult, JobRecord, JobState } from './types.js';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mcp_jobs (
  idempotency_key TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE,
  tool_name TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('CLAIMED','RUNNING','SUCCEEDED','FAILED','UNKNOWN_TIMEOUT')),
  result_inline TEXT,
  artifact_uri TEXT,
  artifact_sha256 TEXT,
  output_preview TEXT,
  error_message TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  lease_expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_jobs_state_lease ON mcp_jobs(state, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_mcp_jobs_expires ON mcp_jobs(expires_at);
`;

export class JobStore {
  private readonly db: Database.Database;
  private readonly claimTx: Database.Transaction<
    (params: {
      idempotencyKey: string;
      toolName: string;
      inputHash: string;
      nowMs: number;
      leaseTtlMs: number;
      jobTtlMs: number;
    }) => ClaimResult
  >;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA_SQL);

    const insertStmt = this.db.prepare(`
      INSERT INTO mcp_jobs (
        idempotency_key, job_id, tool_name, input_hash, state,
        result_inline, artifact_uri, artifact_sha256, output_preview, error_message,
        attempt_count, lease_expires_at, created_at, updated_at, expires_at
      ) VALUES (
        @idempotency_key, @job_id, @tool_name, @input_hash, 'CLAIMED',
        NULL, NULL, NULL, NULL, NULL,
        1, @lease_expires_at, @created_at, @updated_at, @expires_at
      ) ON CONFLICT(idempotency_key) DO NOTHING
    `);

    const selectByKeyStmt = this.db.prepare(`
      SELECT * FROM mcp_jobs WHERE idempotency_key = ?
    `);

    this.claimTx = this.db.transaction((params) => {
      const jobId = randomUUID();
      const info = insertStmt.run({
        idempotency_key: params.idempotencyKey,
        job_id: jobId,
        tool_name: params.toolName,
        input_hash: params.inputHash,
        lease_expires_at: params.nowMs + params.leaseTtlMs,
        created_at: params.nowMs,
        updated_at: params.nowMs,
        expires_at: params.nowMs + params.jobTtlMs,
      });

      const row = selectByKeyStmt.get(params.idempotencyKey) as JobRecord;
      if (info.changes === 1) {
        return { outcome: 'CLAIMED', job: row };
      }
      if (row.input_hash !== params.inputHash) {
        return {
          outcome: 'CONFLICT',
          idempotency_key: params.idempotencyKey,
          existingJobId: row.job_id,
        };
      }
      return { outcome: 'DUPLICATE', job: row };
    });
  }

  getJournalMode(): string {
    return String(this.db.pragma('journal_mode', { simple: true }));
  }

  claimJob(params: {
    idempotencyKey: string;
    toolName: string;
    inputHash: string;
    nowMs: number;
    leaseTtlMs: number;
    jobTtlMs: number;
  }): ClaimResult {
    return this.claimTx(params);
  }

  markRunning(jobId: string, nowMs: number): void {
    this.db
      .prepare(`UPDATE mcp_jobs SET state = 'RUNNING', updated_at = ? WHERE job_id = ? AND state = 'CLAIMED'`)
      .run(nowMs, jobId);
  }

  completeJob(params: {
    jobId: string;
    state: 'SUCCEEDED' | 'FAILED';
    resultInline: string | null;
    artifactUri: string | null;
    artifactSha256: string | null;
    outputPreview: string | null;
    errorMessage: string | null;
    nowMs: number;
  }): boolean {
    const info = this.db
      .prepare(
        `UPDATE mcp_jobs
         SET state = @state,
             result_inline = @result_inline,
             artifact_uri = @artifact_uri,
             artifact_sha256 = @artifact_sha256,
             output_preview = @output_preview,
             error_message = @error_message,
             updated_at = @updated_at
         WHERE job_id = @job_id`
      )
      .run({
        job_id: params.jobId,
        state: params.state,
        result_inline: params.resultInline,
        artifact_uri: params.artifactUri,
        artifact_sha256: params.artifactSha256,
        output_preview: params.outputPreview,
        error_message: params.errorMessage,
        updated_at: params.nowMs,
      });
    return info.changes === 1;
  }

  resolveJob(
    jobId: string,
    state: 'SUCCEEDED' | 'FAILED',
    note: string | undefined,
    nowMs: number
  ): JobRecord | null {
    const existing = this.getJobById(jobId);
    if (!existing) return null;

    const errorMessage =
      state === 'FAILED' ? (note ?? existing.error_message ?? 'Resolved as FAILED') : null;
    const resultInline =
      state === 'SUCCEEDED'
        ? (existing.result_inline ?? (note ? JSON.stringify({ resolvedNote: note }) : JSON.stringify({ resolved: true })))
        : existing.result_inline;

    this.db
      .prepare(
        `UPDATE mcp_jobs
         SET state = ?, result_inline = ?, error_message = ?, updated_at = ?
         WHERE job_id = ?`
      )
      .run(state, resultInline, errorMessage, nowMs, jobId);

    return this.getJobById(jobId);
  }

  getJobById(jobId: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM mcp_jobs WHERE job_id = ?').get(jobId) as
      | JobRecord
      | undefined;
    return row ?? null;
  }

  listJobs(state?: JobState): JobRecord[] {
    if (state) {
      return this.db
        .prepare('SELECT * FROM mcp_jobs WHERE state = ? ORDER BY created_at DESC')
        .all(state) as JobRecord[];
    }
    return this.db.prepare('SELECT * FROM mcp_jobs ORDER BY created_at DESC').all() as JobRecord[];
  }

  reapExpiredLeases(nowMs: number): JobRecord[] {
    const tx = this.db.transaction((ts: number): JobRecord[] => {
      const expired = this.db
        .prepare(
          `SELECT * FROM mcp_jobs
           WHERE state IN ('CLAIMED', 'RUNNING') AND lease_expires_at < ?`
        )
        .all(ts) as JobRecord[];

      if (expired.length > 0) {
        this.db
          .prepare(
            `UPDATE mcp_jobs
             SET state = 'UNKNOWN_TIMEOUT', updated_at = ?
             WHERE state IN ('CLAIMED', 'RUNNING') AND lease_expires_at < ?`
          )
          .run(ts, ts);
      }

      return expired.map((row) => ({ ...row, state: 'UNKNOWN_TIMEOUT' as const, updated_at: ts }));
    });
    return tx(nowMs);
  }

  deleteExpiredJobs(nowMs: number): JobRecord[] {
    const tx = this.db.transaction((ts: number): JobRecord[] => {
      const expired = this.db
        .prepare('SELECT * FROM mcp_jobs WHERE expires_at < ?')
        .all(ts) as JobRecord[];

      if (expired.length > 0) {
        this.db.prepare('DELETE FROM mcp_jobs WHERE expires_at < ?').run(ts);
      }
      return expired;
    });
    return tx(nowMs);
  }

  checkHealth(): boolean {
    try {
      const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  close(): void {
    this.db.close();
  }
}
