import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ArtifactSecurityError,
  readArtifactSlice,
  resolveArtifactPath,
  storeResultPayload,
} from '../src/artifacts.js';
import { sha256Hex } from '../src/canonical-json.js';

describe('stuw artifact offload and path safety', () => {
  it('stores payloads >16384 bytes as verified artifact files and supports sliced reads', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stuw-art-'));
    try {
      const jobId = '11111111-2222-4333-8444-555555555555';
      const bigPayload = {
        records: 'x'.repeat(20_000),
        count: 42,
      };
      const serialized = JSON.stringify(bigPayload);
      assert.ok(Buffer.byteLength(serialized, 'utf8') > 16384);

      const stored = await storeResultPayload(dir, jobId, bigPayload, 16384);
      assert.equal(stored.resultInline, null);
      assert.equal(stored.artifactUri, `artifact://${jobId}`);
      assert.equal(stored.artifactSha256, sha256Hex(serialized));
      assert.ok(stored.outputPreview);
      const previewObj = JSON.parse(stored.outputPreview) as {
        topLevelKeys: string[];
        byteLength: number;
        preview: string;
      };
      assert.deepEqual(previewObj.topLevelKeys.sort(), ['count', 'records']);
      assert.equal(previewObj.byteLength, Buffer.byteLength(serialized, 'utf8'));
      assert.ok(previewObj.preview.length <= 512);

      const fileContent = await readFile(path.join(dir, `${jobId}.json`), 'utf8');
      assert.equal(fileContent, serialized);

      const slice1 = await readArtifactSlice(dir, jobId, 0, 100);
      assert.equal(slice1.chunk.length, 100);
      assert.equal(slice1.hasMore, true);
      assert.equal(slice1.totalBytes, Buffer.byteLength(serialized, 'utf8'));

      const slice2 = await readArtifactSlice(dir, jobId, 100, 100);
      assert.equal(slice1.chunk + slice2.chunk, serialized.slice(0, 200));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps small payloads inline when <= inlineLimitBytes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stuw-art-small-'));
    try {
      const stored = await storeResultPayload(dir, '22222222-2222-4333-8444-555555555555', { ok: true }, 16384);
      assert.equal(stored.resultInline, '{"ok":true}');
      assert.equal(stored.artifactUri, null);
      assert.equal(stored.artifactSha256, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects path traversal job_id values', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stuw-art-trav-'));
    try {
      assert.throws(() => resolveArtifactPath(dir, '../etc/passwd'), ArtifactSecurityError);
      assert.throws(() => resolveArtifactPath(dir, '..\\windows\\win.ini'), ArtifactSecurityError);
      assert.throws(() => resolveArtifactPath(dir, 'nested/job'), ArtifactSecurityError);
      await assert.rejects(() => readArtifactSlice(dir, '../etc/passwd'), ArtifactSecurityError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
