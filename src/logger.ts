import type { JobState } from './types.js';

export interface AuditLogEvent {
  timestamp: string;
  event: string;
  jobId: string | null;
  state: JobState | null;
}

export interface AuditLogger {
  log(event: string, jobId?: string | null, state?: JobState | null): void;
}

export function createLogger(stream: NodeJS.WritableStream = process.stdout, silent = false): AuditLogger {
  return {
    log(event: string, jobId: string | null = null, state: JobState | null = null): void {
      if (silent) return;
      const entry: AuditLogEvent = {
        timestamp: new Date().toISOString(),
        event,
        jobId,
        state,
      };
      stream.write(JSON.stringify(entry) + '\n');
    },
  };
}
