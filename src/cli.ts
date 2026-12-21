#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { JobStore } from './db.js';
import { createLogger } from './logger.js';
import { runProbe } from './probe.js';
import { startStuwServer } from './server.js';
import type { JobState } from './types.js';

const TOOL_VERSION = '0.1.0';
const VALID_STATES = new Set<JobState>([
  'CLAIMED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'UNKNOWN_TIMEOUT',
]);

export async function runCli(argv: string[]): Promise<number> {
  const program = new Command();
  let exitCode = 0;

  program
    .name('stuw')
    .description('Async queue and idempotency sidecar for slow n8n MCP webhooks.')
    .version(TOOL_VERSION)
    .exitOverride()
    .configureOutput({
      writeOut: (str) => process.stdout.write(str),
      writeErr: (str) => process.stderr.write(str),
    });

  program
    .command('serve')
    .description('Start the stuw HTTP/MCP sidecar server')
    .requiredOption('--config <file>', 'Path to stuw.yaml config file')
    .action(async (opts: { config: string }) => {
      const config = await loadConfig(opts.config);
      const callbackSecret = process.env[config.callbackSecretEnv];
      if (!callbackSecret || callbackSecret.trim() === '') {
        throw new Error(
          `Callback secret environment variable "${config.callbackSecretEnv}" is unset or empty.`
        );
      }

      const store = new JobStore(config.dbPath);
      const logger = createLogger(process.stdout, false);
      const running = await startStuwServer({
        config,
        store,
        callbackSecret,
        logger,
      });

      logger.log('server_started', null, null);
      process.stderr.write(`stuw listening on ${running.url}\n`);

      const shutdown = async (): Promise<void> => {
        logger.log('server_stopping', null, null);
        await running.close();
        store.close();
        process.exit(0);
      };

      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());

      // Keep promise pending until signal
      await new Promise<void>(() => {});
    });

  program
    .command('inspect')
    .description('Inspect jobs stored in a stuw SQLite database')
    .requiredOption('--db <file>', 'Path to stuw SQLite database')
    .option('--state <state>', 'Filter by job state')
    .option('--job-id <id>', 'Inspect a single job by UUID')
    .action((opts: { db: string; state?: string; jobId?: string }) => {
      const store = new JobStore(opts.db);
      try {
        if (opts.jobId) {
          const job = store.getJobById(opts.jobId);
          if (!job) {
            process.stderr.write(`Job not found: ${opts.jobId}\n`);
            exitCode = 1;
            return;
          }
          process.stdout.write(JSON.stringify(job, null, 2) + '\n');
          exitCode = 0;
          return;
        }

        if (opts.state && !VALID_STATES.has(opts.state as JobState)) {
          throw new Error(`Invalid --state "${opts.state}"`);
        }

        const jobs = store.listJobs(opts.state as JobState | undefined);
        process.stdout.write(JSON.stringify(jobs, null, 2) + '\n');
        exitCode = 0;
      } finally {
        store.close();
      }
    });

  program
    .command('resolve')
    .description('Manually resolve a timed-out or stuck job to SUCCEEDED or FAILED')
    .requiredOption('--db <file>', 'Path to stuw SQLite database')
    .requiredOption('--job-id <id>', 'Target job UUID')
    .requiredOption('--state <state>', 'Terminal state: SUCCEEDED or FAILED')
    .option('--note <text>', 'Optional operator resolution note')
    .action((opts: { db: string; jobId: string; state: string; note?: string }) => {
      if (opts.state !== 'SUCCEEDED' && opts.state !== 'FAILED') {
        throw new Error(`Invalid --state "${opts.state}". Must be SUCCEEDED or FAILED.`);
      }
      const store = new JobStore(opts.db);
      try {
        const updated = store.resolveJob(opts.jobId, opts.state, opts.note, Date.now());
        if (!updated) {
          process.stderr.write(`Job not found: ${opts.jobId}\n`);
          exitCode = 1;
          return;
        }
        process.stdout.write(
          `Resolved job ${updated.job_id} -> ${updated.state}\n`
        );
        exitCode = 0;
      } finally {
        store.close();
      }
    });

  program
    .command('probe')
    .description('Run a local self-contained conformance check of idempotency and HMAC enforcement')
    .option('--config <file>', 'Optional config file to validate before running local probe')
    .action(async (opts: { config?: string }) => {
      if (opts.config) {
        await loadConfig(opts.config);
      }
      const result = await runProbe();
      for (const check of result.checks) {
        process.stdout.write(
          `[${check.passed ? 'PASS' : 'FAIL'}] ${check.name}: ${check.detail}\n`
        );
      }
      exitCode = result.passed ? 0 : 1;
    });

  try {
    await program.parseAsync(argv);
    return exitCode;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version') {
        return 0;
      }
      return 2;
    }
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    return 2;
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli(process.argv).then((code) => {
    process.exitCode = code;
  });
}
