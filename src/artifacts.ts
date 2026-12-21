import { mkdir, open, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from './canonical-json.js';

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface StoredResult {
  resultInline: string | null;
  artifactUri: string | null;
  artifactSha256: string | null;
  outputPreview: string | null;
}

export interface ArtifactSlice {
  jobId: string;
  offset: number;
  limit: number;
  totalBytes: number;
  hasMore: boolean;
  chunk: string;
}

export class ArtifactSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactSecurityError';
  }
}

export function resolveArtifactPath(artifactDir: string, jobId: string): string {
  if (!SAFE_JOB_ID_RE.test(jobId)) {
    throw new ArtifactSecurityError(`Invalid job_id for artifact access: ${jobId}`);
  }
  const baseDir = path.resolve(artifactDir);
  const resolved = path.resolve(baseDir, `${jobId}.json`);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new ArtifactSecurityError('Artifact path escapes configured artifactDir');
  }
  return resolved;
}

function buildOutputPreview(result: unknown, serialized: string, byteLength: number): string {
  const topLevelKeys =
    result && typeof result === 'object' && !Array.isArray(result)
      ? Object.keys(result as Record<string, unknown>).sort()
      : [];
  return JSON.stringify({
    topLevelKeys,
    byteLength,
    preview: serialized.slice(0, 512),
  });
}

export async function storeResultPayload(
  artifactDir: string,
  jobId: string,
  result: unknown,
  inlineLimitBytes: number
): Promise<StoredResult> {
  const serialized = JSON.stringify(result === undefined ? null : result);
  const bytes = Buffer.from(serialized, 'utf8');

  if (bytes.length <= inlineLimitBytes) {
    return {
      resultInline: serialized,
      artifactUri: null,
      artifactSha256: null,
      outputPreview: null,
    };
  }

  await mkdir(path.resolve(artifactDir), { recursive: true });
  const targetPath = resolveArtifactPath(artifactDir, jobId);
  await writeFile(targetPath, bytes);

  return {
    resultInline: null,
    artifactUri: `artifact://${jobId}`,
    artifactSha256: sha256Hex(bytes),
    outputPreview: buildOutputPreview(result, serialized, bytes.length),
  };
}

export async function readArtifactSlice(
  artifactDir: string,
  jobId: string,
  offset = 0,
  limit = 16384
): Promise<ArtifactSlice> {
  const targetPath = resolveArtifactPath(artifactDir, jobId);
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.max(1, Math.min(1_048_576, Math.floor(limit)));

  const info = await stat(targetPath);
  const totalBytes = info.size;

  if (safeOffset >= totalBytes) {
    return {
      jobId,
      offset: safeOffset,
      limit: safeLimit,
      totalBytes,
      hasMore: false,
      chunk: '',
    };
  }

  const readLen = Math.min(safeLimit, totalBytes - safeOffset);
  const buf = Buffer.alloc(readLen);
  const fh = await open(targetPath, 'r');
  try {
    const { bytesRead } = await fh.read(buf, 0, readLen, safeOffset);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    return {
      jobId,
      offset: safeOffset,
      limit: safeLimit,
      totalBytes,
      hasMore: safeOffset + bytesRead < totalBytes,
      chunk,
    };
  } finally {
    await fh.close();
  }
}

export async function deleteArtifactFile(artifactDir: string, jobId: string): Promise<void> {
  if (!SAFE_JOB_ID_RE.test(jobId)) return;
  const targetPath = resolveArtifactPath(artifactDir, jobId);
  await rm(targetPath, { force: true });
}
