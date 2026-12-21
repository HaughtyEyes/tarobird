import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

/** A throwaway minisign key pair in the App updater's base64 file format. */
export function testMinisignKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519'), id = randomBytes(8);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const file = lines => Buffer.from(lines.join('\n') + '\n').toString('base64');
  return {
    publicKey: file(['untrusted comment: test key', Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64')]),
    sign(data, comment) {
      const signature = sign(null, createHash('blake2b512').update(data).digest(), privateKey);
      return file(['untrusted comment: test signature', Buffer.concat([Buffer.from('ED'), id, signature]).toString('base64'),
        `trusted comment: ${comment}`, sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey).toString('base64')]);
    },
  };
}
