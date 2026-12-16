// Proves the commands the Sign release dialog shows produce a signature the server accepts.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { OPERATOR_KEY_FILE, nodeSignCommand, opensslSignCommand, visibleSigningMessage } from './release-signing.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const directory = mkdtempSync(join(tmpdir(), 'release-signing-'));
writeFileSync(join(directory, OPERATOR_KEY_FILE), privateKey.export({ type: 'pkcs8', format: 'pem' }));
after(() => rmSync(directory, { recursive: true, force: true }));

// The digest the server sends: SHA-256 of the U+001F-joined release id, manifest hash and time.
const digest = createHash('sha256').update('rel-1\u001fabc\u001f2026-12-14T10:11:12.345Z').digest();

function signsDigest(signatureBase64: string): boolean {
  return verify(null, digest, publicKey, Buffer.from(signatureBase64.trim(), 'base64'));
}

describe('nodeSignCommand', () => {
  it('prints a signature of the digest that verifies under the public key', () => {
    const output = execFileSync('sh', ['-c', nodeSignCommand(digest.toString('base64'))], { cwd: directory, encoding: 'utf8' });
    assert.equal(signsDigest(output), true);
  });

  it('refuses a digest that is not base64 rather than putting it on a command line', () => {
    assert.throws(() => nodeSignCommand("x'; rm -rf / #"), /not base64/);
  });
});

describe('opensslSignCommand', () => {
  const openssl = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  const hasOpenssl3 = openssl.status === 0 && /^OpenSSL ([3-9]|\d{2,})\./.test(openssl.stdout);
  it('prints a one-line signature of the digest that verifies under the public key', { skip: hasOpenssl3 ? false : 'OpenSSL 3 or later is not installed' }, () => {
    const output = execFileSync('sh', ['-c', opensslSignCommand(digest.toString('base64'))], { cwd: directory, encoding: 'utf8' });
    assert.equal(output.includes('\n'), false);
    assert.equal(signsDigest(output), true);
  });
});

describe('visibleSigningMessage', () => {
  it('shows each U+001F separator as a visible symbol', () => {
    assert.equal(visibleSigningMessage('a\u001fb\u001fc'), 'a␟b␟c');
  });
});
