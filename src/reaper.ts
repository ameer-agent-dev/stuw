import { deleteArtifactFile } from './artifacts.js';
import type { JobStore } from './db.js';
import type { AuditLogger } from './logger.js';

export interface ReapSummary {
  timedOutJobIds: string[];
  deletedJobIds: string[];
}

export async function reapExpiredJobs(
  store: JobStore,
  artifactDir: string,
  nowMs: number,
  logger?: AuditLogger
): Promise<ReapSummary> {
  const timedOut = store.reapExpiredLeases(nowMs);
  for (const job of timedOut) {
    logger?.log('job_lease_expired', job.job_id, 'UNKNOWN_TIMEOUT');
  }

  const deleted = store.deleteExpiredJobs(nowMs);
  for (const job of deleted) {
    if (job.artifact_uri) {
      await deleteArtifactFile(artifactDir, job.job_id);
    }
    logger?.log('job_expired_deleted', job.job_id, job.state);
  }

  return {
    timedOutJobIds: timedOut.map((j) => j.job_id),
    deletedJobIds: deleted.map((j) => j.job_id),
  };
}
