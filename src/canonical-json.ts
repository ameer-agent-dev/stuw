import { createHash } from 'node:crypto';

function serializeCanonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 'null'
        : serializeCanonical(item)
    );
    return `[${items.join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const prop = record[key];
    if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${serializeCanonical(prop)}`);
  }
  return `{${pairs.join(',')}}`;
}

export function canonicalJson(value: unknown): string {
  return serializeCanonical(value);
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function stripIgnoredFields(
  value: Record<string, unknown>,
  ignoreFields?: string[]
): Record<string, unknown> {
  if (!ignoreFields || ignoreFields.length === 0) {
    return value;
  }
  const ignoreSet = new Set(ignoreFields);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!ignoreSet.has(k)) {
      out[k] = v;
    }
  }
  return out;
}
