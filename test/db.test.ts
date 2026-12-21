import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JobStore } from '../src/db.js';

describe('stuw SQLite JobStore', () => {
  it('enables WAL mode, enforces atomic claim uniqueness, detects payload conflict, and supports resolve', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stuw-db-'));
    const dbPath = path.join(dir, 'stuw.sqlite');
    const store = new JobStore(dbPath);
    try {
      assert.equal(store.getJournalMode().toLowerCase(), 'wal');
      assert.equal(store.checkHealth(), true);

      const now = 1_700_000_000_000;
      const first = store.claimJob({
        idempotencyKey: 'op-1',
        toolName: 'slow_report',
        inputHash: 'hash-aaa',
        nowMs: now,
        leaseTtlMs: 300_000,
        jobTtlMs: 86_400_000,
      });
      assert.equal(first.outcome, 'CLAIMED');
      assert.match(
        first.job.job_id,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
      assert.equal(first.job.state, 'CLAIMED');

      // Duplicate key with identical payload hash returns existing job
      const dup = store.claimJob({
        idempotencyKey: 'op-1',
        toolName: 'slow_report',
        inputHash: 'hash-aaa',
        nowMs: now + 1000,
        leaseTtlMs: 300_000,
        jobTtlMs: 86_400_000,
      });
      assert.equal(dup.outcome, 'DUPLICATE');
      assert.equal(dup.job.job_id, first.job.job_id);

      // Duplicate key with mutated payload hash returns CONFLICT
      const conflict = store.claimJob({
        idempotencyKey: 'op-1',
        toolName: 'slow_report',
        inputHash: 'hash-bbb',
        nowMs: now + 2000,
        leaseTtlMs: 300_000,
        jobTtlMs: 86_400_000,
      });
      assert.equal(conflict.outcome, 'CONFLICT');
      assert.equal(conflict.idempotency_key, 'op-1');

      // Mark running then resolve
      store.markRunning(first.job.job_id, now + 3000);
      assert.equal(store.getJobById(first.job.job_id)?.state, 'RUNNING');

      const resolved = store.resolveJob(first.job.job_id, 'FAILED', 'Manually cancelled after timeout', now + 4000);
      assert.ok(resolved);
      assert.equal(resolved.state, 'FAILED');
      assert.equal(resolved.error_message, 'Manually cancelled after timeout');
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
