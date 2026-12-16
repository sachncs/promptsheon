/**
 * How an operator signs a release outside Promptsheon. The server builds the
 * payload (`GET /api/releases/:id/signing-payload`) with the same functions
 * its sign route verifies with; this module only turns that payload into
 * commands an operator can paste, so the console never re-derives the format.
 * Private keys stay with the operator: the commands read a key file on their
 * machine and print the base64 signature to paste back.
 */

/** File name the commands read the operator's Ed25519 private key (PKCS#8 PEM) from. */
export const OPERATOR_KEY_FILE = 'operator-key.pem';

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The digest as it may sit inside a single-quoted shell word. The server
 * always sends base64; anything else is refused rather than pasted into a
 * command line.
 *
 * @throws Error when `digestBase64` is not base64.
 */
function quotedDigest(digestBase64: string): string {
  if (!BASE64.test(digestBase64)) throw new Error('the release digest is not base64');
  return `'${digestBase64}'`;
}

/**
 * An OpenSSL 3 (or later) command that signs the release digest with `keyFile` and prints the base64
 * signature on one line.
 */
export function opensslSignCommand(digestBase64: string, keyFile: string = OPERATOR_KEY_FILE): string {
  return `printf '%s' ${quotedDigest(digestBase64)} | openssl base64 -d -A > release.digest && `
    + `openssl pkeyutl -sign -inkey ${keyFile} -rawin -in release.digest | openssl base64 -A`;
}

/** A Node.js command that signs the release digest with `keyFile` and prints the base64 signature. */
export function nodeSignCommand(digestBase64: string, keyFile: string = OPERATOR_KEY_FILE): string {
  return `node -e "const c=require('node:crypto');`
    + `process.stdout.write(c.sign(null,Buffer.from(${quotedDigest(digestBase64)},'base64'),`
    + `c.createPrivateKey(require('node:fs').readFileSync('${keyFile}'))).toString('base64'))"`;
}

/** The message's U+001F field separators made visible, for showing it to a person. */
export function visibleSigningMessage(message: string): string {
  return message.split('\u001f').join('␟');
}
