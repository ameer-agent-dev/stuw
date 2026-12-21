import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), '.test-dist', 'src', 'cli.js');

describe('stuw probe CLI conformance check', () => {
  it('runs stuw probe end-to-end and exits 0', async () => {
    const res = await execFileAsync(process.execPath, [CLI_PATH, 'probe'], {
      encoding: 'utf8',
    });
    assert.ok(res.stdout.includes('PASS'));
  });
});
