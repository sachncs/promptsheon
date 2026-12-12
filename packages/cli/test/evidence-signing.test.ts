import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeEvidenceExport, describeEvidenceVerify, evidenceExportCommand, evidenceExportPageFile, evidenceVerifyCommand, formatKeyring } from '../src/commands.js';
import { formatSignatureSidecar, keyIdOf, parsePublicKeyring, readSignatureFile } from '../src/signature.js';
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
    const keyId = keyIdOf(pair.publicKey);
    const result = await evidenceExportCommand(rawClient({ 'x-promptsheon-signature': signature, 'x-promptsheon-signature-key-id': keyId }), file);
    expect(result).toEqual({ file, signatureFile: `${file}.sig`, keyId, items: 1, pages: [{ file, signatureFile: `${file}.sig`, keyId, items: 1 }] });
    expect((await readFile(file)).equals(body)).toBe(true);
    expect(JSON.parse(await readFile(`${file}.sig`, 'utf8'))).toEqual({ algorithm: 'ed25519', keyId, signature });
    expect(await evidenceVerifyCommand(file, join(dir, 'key.pem'))).toEqual({ file, signatureFile: `${file}.sig`, valid: true, keyId, matchedKeyId: keyId, reason: 'verified' });
  });

  it('saves an unsigned export without a signature file', async () => {
    const file = join(dir, 'evidence.json');
    expect(await evidenceExportCommand(rawClient({}), file)).toEqual({ file, signatureFile: null, keyId: null, items: 1, pages: [{ file, signatureFile: null, keyId: null, items: 1 }] });
    await expect(readFile(`${file}.sig`)).rejects.toThrow(/ENOENT/);
  });

  it('removes a signature left by an earlier signed export when the new export is unsigned', async () => {
    const file = join(dir, 'evidence.json');
    await evidenceExportCommand(rawClient({ 'x-promptsheon-signature': signature, 'x-promptsheon-signature-key-id': keyIdOf(pair.publicKey) }), file);
    await evidenceExportCommand(rawClient({}), file);
    await expect(readFile(`${file}.sig`)).rejects.toThrow(/ENOENT/);
  });

  it('refuses a signed export whose key id header is missing or malformed, and leaves no file behind', async () => {
    const file = join(dir, 'evidence.json');
    await expect(evidenceExportCommand(rawClient({ 'x-promptsheon-signature': signature }), file)).rejects.toThrow(/signature-key-id is missing/);
    await expect(evidenceExportCommand(rawClient({ 'x-promptsheon-signature': signature, 'x-promptsheon-signature-key-id': 'ABC' }), file)).rejects.toThrow(/not a key id/);
    await expect(readFile(file)).rejects.toThrow(/ENOENT/);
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

const retiredPair = generateKeyPairSync('ed25519');
const retiredPublicKeyPem = retiredPair.publicKey.export({ format: 'pem', type: 'spki' }).toString();

describe('multi-page evidence export', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cli-evidence-pages-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A server with three pages chained by cursor, each signed on its own. */
  function pagedClient(requests: string[]): RawApiClient {
    const pages = new Map<string | null, { cursor: string | null; nextCursor: string | null; items: Array<{ id: string }> }>([
      [null, { cursor: null, nextCursor: 'c2', items: [{ id: 'e-1' }, { id: 'e-2' }] }],
      ['c2', { cursor: 'c2', nextCursor: 'c3', items: [{ id: 'e-3' }, { id: 'e-4' }] }],
      ['c3', { cursor: 'c3', nextCursor: null, items: [{ id: 'e-5' }] }],
    ]);
    return {
      getRaw: async (path) => {
        requests.push(path);
        const cursor = new URL(path, 'http://x').searchParams.get('cursor');
        const page = pages.get(cursor);
        if (!page) throw new Error(`no page for ${path}`);
        const pageBody = Buffer.from(JSON.stringify({ schemaVersion: '1.0', organizationId: 'org-1', ...page }), 'utf8');
        return { body: pageBody, headers: new Headers({ 'x-promptsheon-signature': sign(null, pageBody, pair.privateKey).toString('base64'), 'x-promptsheon-signature-key-id': keyIdOf(pair.publicKey) }) };
      },
    };
  }

  it('saves every page as its own file and signature, following the cursor until it ends', async () => {
    const file = join(dir, 'evidence.json');
    await writeFile(join(dir, 'key.pem'), publicKeyPem);
    // Pages 4 and 5 of an earlier, longer export must not sit beside this one.
    await writeFile(evidenceExportPageFile(file, 4), 'stale');
    await writeFile(`${evidenceExportPageFile(file, 4)}.sig`, 'stale');
    await writeFile(evidenceExportPageFile(file, 5), 'stale');
    await writeFile(join(dir, 'evidence.page-x.json'), 'not a page');
    const requests: string[] = [];
    const result = await evidenceExportCommand(pagedClient(requests), file);
    expect(requests).toEqual(['/evidence/export?limit=500', '/evidence/export?limit=500&cursor=c2', '/evidence/export?limit=500&cursor=c3']);
    expect(result.items).toBe(5);
    expect(result.pages.map((page) => [page.file, page.items])).toEqual([
      [file, 2],
      [join(dir, 'evidence.page-2.json'), 2],
      [join(dir, 'evidence.page-3.json'), 1],
    ]);
    for (const page of result.pages) {
      expect((await evidenceVerifyCommand(page.file, join(dir, 'key.pem'))).valid).toBe(true);
    }
    expect((await readdir(dir)).sort()).toEqual([
      'evidence.json', 'evidence.json.sig', 'evidence.page-2.json', 'evidence.page-2.json.sig',
      'evidence.page-3.json', 'evidence.page-3.json.sig', 'evidence.page-x.json', 'key.pem',
    ]);
    expect(describeEvidenceExport(result)).toContain('saved 5 evidence records in 3 pages');
  });

  it('leaves the previous complete export untouched when a later export fails partway', async () => {
    const file = join(dir, 'evidence.json');
    await writeFile(join(dir, 'key.pem'), publicKeyPem);
    await evidenceExportCommand(pagedClient([]), file);
    const before = new Map<string, Buffer>();
    for (const name of await readdir(dir)) before.set(name, await readFile(join(dir, name)));
    // A new export whose first two pages arrive, with different content, and whose third request fails.
    let calls = 0;
    const failing: RawApiClient = {
      getRaw: async () => {
        calls += 1;
        if (calls === 3) throw new Error('connection reset');
        const pageBody = Buffer.from(JSON.stringify({ schemaVersion: '1.0', organizationId: 'org-1', nextCursor: `n${calls}`, items: [{ id: `new-${calls}` }] }), 'utf8');
        return { body: pageBody, headers: new Headers() };
      },
    };
    await expect(evidenceExportCommand(failing, file)).rejects.toThrow(/connection reset/);
    expect(calls).toBe(3);
    // Same files, same bytes, and no staging directory left behind.
    expect((await readdir(dir)).sort()).toEqual([...before.keys()].sort());
    for (const [name, bytes] of before) expect((await readFile(join(dir, name))).equals(bytes)).toBe(true);
    for (const page of [1, 2, 3]) {
      expect((await evidenceVerifyCommand(evidenceExportPageFile(file, page), join(dir, 'key.pem'))).valid).toBe(true);
    }
  });

  it('stops with an error when the server repeats a cursor instead of paging forever', async () => {
    const looping: RawApiClient = {
      getRaw: async () => ({ body: Buffer.from('{"nextCursor":"same","items":[]}'), headers: new Headers() }),
    };
    await expect(evidenceExportCommand(looping, join(dir, 'evidence.json'))).rejects.toThrow(/repeated a page cursor/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('rejects a page that is not an export document', async () => {
    const broken: RawApiClient = { getRaw: async () => ({ body: Buffer.from('{"items":"no"}'), headers: new Headers() }) };
    await expect(evidenceExportCommand(broken, join(dir, 'evidence.json'))).rejects.toThrow(/no items array/);
  });
});

describe('verifying by key id after a rotation', () => {
  let dir = '';
  const retiredSignature = sign(null, body, retiredPair.privateKey).toString('base64');
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cli-evidence-keys-'));
    await writeFile(join(dir, 'evidence.json'), body);
    // The keyring `evidence signing-keys` prints: the current key, then the retired one.
    await writeFile(join(dir, 'keys.pem'), formatKeyring({ keys: [
      { keyId: keyIdOf(pair.publicKey), status: 'current', publicKeyPem },
      { keyId: keyIdOf(retiredPair.publicKey), status: 'retired', publicKeyPem: retiredPublicKeyPem },
    ] }));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('verifies a file signed with a retired key by the key id its signature names', async () => {
    const file = join(dir, 'evidence.json');
    const retiredId = keyIdOf(retiredPair.publicKey);
    await writeFile(`${file}.sig`, formatSignatureSidecar(retiredSignature, retiredId));
    const result = await evidenceVerifyCommand(file, join(dir, 'keys.pem'));
    expect(result).toEqual({ file, signatureFile: `${file}.sig`, valid: true, keyId: retiredId, matchedKeyId: retiredId, reason: 'verified' });
    expect(describeEvidenceVerify(result)).toBe(`valid: ${file} (key ${retiredId})`);
  });

  it('fails a key id that is not in the key file, even when another key there would verify', async () => {
    const file = join(dir, 'evidence.json');
    const unknownId = 'f'.repeat(64);
    await writeFile(`${file}.sig`, formatSignatureSidecar(retiredSignature, unknownId));
    const result = await evidenceVerifyCommand(file, join(dir, 'keys.pem'));
    expect(result).toEqual({ file, signatureFile: `${file}.sig`, valid: false, keyId: unknownId, matchedKeyId: null, reason: 'unknown-key-id' });
    expect(describeEvidenceVerify(result)).toMatch(/^INVALID: .*not in the key file/);
  });

  it('fails a signature checked against the key its key id names when another key made it', async () => {
    const file = join(dir, 'evidence.json');
    await writeFile(`${file}.sig`, formatSignatureSidecar(retiredSignature, keyIdOf(pair.publicKey)));
    expect(await evidenceVerifyCommand(file, join(dir, 'keys.pem'))).toMatchObject({ valid: false, matchedKeyId: null, reason: 'bad-signature' });
  });

  it('accepts a bare signature from the first signing CLI when any key in the file verifies it, and names that key', async () => {
    const file = join(dir, 'evidence.json');
    const retiredId = keyIdOf(retiredPair.publicKey);
    await writeFile(`${file}.sig`, `${retiredSignature}\n`);
    const result = await evidenceVerifyCommand(file, join(dir, 'keys.pem'));
    expect(result).toEqual({ file, signatureFile: `${file}.sig`, valid: true, keyId: null, matchedKeyId: retiredId, reason: 'verified' });
    expect(describeEvidenceVerify(result)).toBe(`valid: ${file} (key ${retiredId}, found by trying each key: the signature file names none)`);
  });

  it('fails a JSON signature file that names no key, even when a key in the file would verify it', async () => {
    const file = join(dir, 'evidence.json');
    await writeFile(`${file}.sig`, `${JSON.stringify({ algorithm: 'ed25519', keyId: null, signature: retiredSignature })}\n`);
    const result = await evidenceVerifyCommand(file, join(dir, 'keys.pem'));
    expect(result).toEqual({ file, signatureFile: `${file}.sig`, valid: false, keyId: null, matchedKeyId: null, reason: 'unnamed-key' });
    expect(describeEvidenceVerify(result)).toMatch(/^INVALID: .*names no signing key/);
  });

  it('reports a damaged signature file as invalid', async () => {
    const file = join(dir, 'evidence.json');
    for (const text of ['{"algorithm":"ed25519"', '{"algorithm":"rsa","keyId":null,"signature":"x"}', '{"algorithm":"ed25519","keyId":"ABC","signature":"x"}']) {
      await writeFile(`${file}.sig`, text);
      expect(await evidenceVerifyCommand(file, join(dir, 'keys.pem'))).toMatchObject({ valid: false, reason: 'malformed-signature-file' });
    }
  });

  it('refuses a key file holding a private key', async () => {
    const privatePem = retiredPair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    expect(() => parsePublicKeyring(`${publicKeyPem}${privatePem}`)).toThrow(/PRIVATE KEY block; only PUBLIC KEY blocks/);
    expect(readSignatureFile(formatSignatureSidecar('sig', 'a'.repeat(64)))).toEqual({ keyId: 'a'.repeat(64), signature: 'sig' });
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
