import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { storeResultPayload } from '../src/artifacts.js';
import { JobStore } from '../src/db.js';
import { reapExpiredJobs } from '../src/reaper.js';

describe('stuw lease reaper and manual resolve', () => {
  it('transitions expired RUNNING jobs to UNKNOWN_TIMEOUT without replaying and cleans expired artifacts', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stuw-reap-'));
    const dbPath = path.join(dir, 'stuw.sqlite');
    const artifactDir = path.join(dir, 'artifacts');
    const store = new JobStore(dbPath);
    try {
      const t0 = 1_700_000_000_000;
      const claim = store.claimJob({
        idempotencyKey: 'slow-op',
        toolName: 'slow_report',
        inputHash: 'hash-1',
        nowMs: t0,
        leaseTtlMs: 10_000,
        jobTtlMs: 60_000,
      });
      assert.equal(claim.outcome, 'CLAIMED');
      store.markRunning(claim.job.job_id, t0 + 50);

      // Reap after lease expires (t0 + 15_000)
      const firstReap = await reapExpiredJobs(store, artifactDir, t0 + 15_000);
      assert.deepEqual(firstReap.timedOutJobIds, [claim.job.job_id]);

      const afterTimeout = store.getJobById(claim.job.job_id);
      assert.ok(afterTimeout);
      assert.equal(afterTimeout.state, 'UNKNOWN_TIMEOUT');
      assert.equal(afterTimeout.attempt_count, 1);

      // Manual resolve works cleanly
      const resolved = store.resolveJob(claim.job.job_id, 'FAILED', 'Confirmed not executed in n8n', t0 + 20_000);
      assert.ok(resolved);
      assert.equal(resolved.state, 'FAILED');

      // Attach an offloaded artifact and reap after job TTL expires
      const stored = await storeResultPayload(artifactDir, claim.job.job_id, { big: 'a'.repeat(20_000) }, 16384);
      store.completeJob({
        jobId: claim.job.job_id,
        state: 'SUCCEEDED',
        resultInline: stored.resultInline,
        artifactUri: stored.artifactUri,
        artifactSha256: stored.artifactSha256,
        outputPreview: stored.outputPreview,
        errorMessage: null,
        nowMs: t0 + 21_000,
      });

      const expiryReap = await reapExpiredJobs(store, artifactDir, t0 + 70_000);
      assert.deepEqual(expiryReap.deletedJobIds, [claim.job.job_id]);
      assert.equal(store.getJobById(claim.job.job_id), null);
      await assert.rejects(() => access(path.join(artifactDir, `${claim.job.job_id}.json`)));
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
