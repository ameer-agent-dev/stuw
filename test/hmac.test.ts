import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { signPayload, verifySignature } from '../src/hmac.js';

describe('stuw HMAC-SHA256 verification', () => {
  const secret = 'super-secret-callback-key';
  const payload = Buffer.from('{"status":"SUCCEEDED","result":{"ok":true}}', 'utf8');

  it('signs and verifies a valid payload', () => {
    const header = signPayload(payload, secret);
    assert.ok(header.startsWith('sha256='));
    assert.equal(header.length, 'sha256='.length + 64);
    assert.equal(verifySignature(payload, header, secret), true);
  });

  it('rejects wrong hex digest without throwing', () => {
    const valid = signPayload(payload, secret);
    const lastChar = valid.endsWith('0') ? '1' : '0';
    const bad = valid.slice(0, -1) + lastChar;
    assert.equal(verifySignature(payload, bad, secret), false);
  });

  it('rejects wrong length or missing prefix without throwing', () => {
    assert.equal(verifySignature(payload, 'sha256=abcd', secret), false);
    assert.equal(verifySignature(payload, 'not-a-valid-header', secret), false);
    assert.equal(verifySignature(payload, undefined, secret), false);
    assert.equal(verifySignature(payload, '', secret), false);
  });

  it('rejects 1-byte modified payload', () => {
    const header = signPayload(payload, secret);
    const modified = Buffer.from('{"status":"SUCCEEDED","result":{"ok":false}}', 'utf8');
    assert.equal(verifySignature(modified, header, secret), false);
  });
});
