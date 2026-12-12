import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evidenceExportCommand, evidenceVerifyCommand } from '../src/commands.js';
import { BadArgsError } from '../src/errors.js';
import { makeClient, type RawApiClient } from '../src/output.js';
import { EXIT } from '../src/version.js';

const pair = generateKeyPairSync('ed25519');
const publicKeyPem = pair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
const otherPublicKeyPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
const body = Buffer.from('{"schemaVersion":"1.0","organizationId":"org-1","items":[{"id":"e-1"}]}', 'utf8');
const signature = sign(null, body, pair.privateKey).toString('base64');

function rawClient(headers: Record<string, string>): RawApiClient {
  return { getRaw: async () => ({ body, headers: new Headers(headers) }) };
}

describe('evidence export and verify', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cli-evidence-'));
    await writeFile(join(dir, 'key.pem'), publicKeyPem);
    await writeFile(join(dir, 'other.pem'), otherPublicKeyPem);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('adds a stable exit code for a failed verification', () => {
    expect(EXIT.SIGNATURE_INVALID).toBe(10);
  });

  it('saves a signed export byte for byte with its detached signature, and the pair verifies', async () => {
    const file = join(dir, 'evidence.json');
    const result = await evidenceExportCommand(rawClient({ 'x-promptsheon-signature': signature, 'x-promptsheon-signature-key-id': 'abc' }), file);
    expect(result).toEqual({ file, signatureFile: `${file}.sig`, keyId: 'abc' });
    expect((await readFile(file)).equals(body)).toBe(true);
    expect(await readFile(`${file}.sig`, 'utf8')).toBe(`${signature}\n`);
    expect(await evidenceVerifyCommand(file, join(dir, 'key.pem'))).toEqual({ file, signatureFile: `${file}.sig`, valid: true });
  });

  it('saves an unsigned export without a signature file', async () => {
    const file = join(dir, 'evidence.json');
    expect(await evidenceExportCommand(rawClient({}), file)).toEqual({ file, signatureFile: null, keyId: null });
    await expect(readFile(`${file}.sig`)).rejects.toThrow(/ENOENT/);
  });

  it('removes a signature left by an earlier signed export when the new export is unsigned', async () => {
    const file = join(dir, 'evidence.json');
    await evidenceExportCommand(rawClient({ 'x-promptsheon-signature': signature }), file);
    await evidenceExportCommand(rawClient({}), file);
    await expect(readFile(`${file}.sig`)).rejects.toThrow(/ENOENT/);
  });

  it('detects a tampered export, a tampered signature and the wrong key', async () => {
    const file = join(dir, 'evidence.json');
    await writeFile(file, body);
    await writeFile(join(dir, 'good.sig'), signature);
    expect((await evidenceVerifyCommand(file, join(dir, 'key.pem'), join(dir, 'good.sig'))).valid).toBe(true);

    await writeFile(join(dir, 'changed.json'), Buffer.from(body.toString('utf8').replace('e-1', 'e-2')));
    expect((await evidenceVerifyCommand(join(dir, 'changed.json'), join(dir, 'key.pem'), join(dir, 'good.sig'))).valid).toBe(false);

    const flipped = Buffer.from(signature, 'base64');
    flipped[0] = (flipped[0] ?? 0) ^ 0x01;
    await writeFile(join(dir, 'flipped.sig'), flipped.toString('base64'));
    expect((await evidenceVerifyCommand(file, join(dir, 'key.pem'), join(dir, 'flipped.sig'))).valid).toBe(false);

    await writeFile(join(dir, 'short.sig'), signature.slice(0, 40));
    expect((await evidenceVerifyCommand(file, join(dir, 'key.pem'), join(dir, 'short.sig'))).valid).toBe(false);

    expect((await evidenceVerifyCommand(file, join(dir, 'other.pem'), join(dir, 'good.sig'))).valid).toBe(false);

    // A 64-byte signature ends in one byte encoded as two characters plus "==";
    // the low four bits of the second character are ignored by a lenient decoder.
    // A signature file changed that way must not verify, even though it decodes to the same bytes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const last = alphabet.indexOf(signature.charAt(signature.length - 3));
    const lenient = `${signature.slice(0, -3)}${alphabet.charAt(last ^ 0x01)}==`;
    expect(Buffer.from(lenient, 'base64').equals(Buffer.from(signature, 'base64'))).toBe(true);
    await writeFile(join(dir, 'lenient.sig'), lenient);
    expect((await evidenceVerifyCommand(file, join(dir, 'key.pem'), join(dir, 'lenient.sig'))).valid).toBe(false);
  });

  it('rejects a key that is not an Ed25519 public key and missing files as bad arguments', async () => {
    const file = join(dir, 'evidence.json');
    await writeFile(file, body);
    await writeFile(`${file}.sig`, signature);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'pem', type: 'spki' }).toString();
    await writeFile(join(dir, 'rsa.pem'), rsa);
    await expect(evidenceVerifyCommand(file, join(dir, 'rsa.pem'))).rejects.toThrow(/must be Ed25519, not rsa/);
    await writeFile(join(dir, 'junk.pem'), 'junk');
    await expect(evidenceVerifyCommand(file, join(dir, 'junk.pem'))).rejects.toBeInstanceOf(BadArgsError);
    await expect(evidenceVerifyCommand(join(dir, 'absent.json'), join(dir, 'key.pem'))).rejects.toThrow(/cannot read .*absent\.json/);
    await expect(evidenceVerifyCommand(file, '')).rejects.toBeInstanceOf(BadArgsError);
  });
});

describe('makeClient().getRaw', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the body bytes and headers unparsed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'x-promptsheon-signature': signature } })));
    const response = await makeClient().getRaw('/evidence/export');
    expect(response.body.equals(body)).toBe(true);
    expect(response.headers.get('x-promptsheon-signature')).toBe(signature);
  });

  it('maps an error status to the CLI error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{"code":"FORBIDDEN","message":"no"}}', { status: 403 })));
    await expect(makeClient().getRaw('/evidence/export')).rejects.toMatchObject({ code: EXIT.AUTH_ERROR });
  });
});
