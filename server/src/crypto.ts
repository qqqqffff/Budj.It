import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

/** What a sealed value is for. Each purpose has its own key, so one kind can never be passed off as another. */
export type Purpose = 'bank-token' | 'session-token' | 'cookie';

const VERSION = 2;
const ID_BYTES = 8;
const HEADER_BYTES = 1 + ID_BYTES;

const derive = (master: Buffer, info: string, bytes: number) =>
  Buffer.from(hkdfSync('sha256', master, '', `budjit/v2/${info}`, bytes));

/** The master keys (32 bytes each): the current one seals, and all of them open. */
export class Keyring {
  #masters = new Map<string, Buffer>();
  /** How everything sealed with the current key begins: version(1) | key ID(8). Not secret. */
  readonly header: Buffer;

  constructor(current: Buffer, old: Buffer[] = []) {
    this.header = Buffer.concat([Buffer.from([VERSION]), derive(current, 'id', ID_BYTES)]);
    for (const master of [current, ...old]) {
      const id = derive(master, 'id', ID_BYTES).toString('hex');
      if (this.#masters.has(id)) throw new Error('the same encryption key is given twice, or two keys share an ID');
      this.#masters.set(id, master);
    }
  }

  /** The key for one purpose, by key ID; undefined when that master key is not configured. */
  key(id: Buffer, purpose: Purpose): Buffer | undefined {
    const master = this.#masters.get(id.toString('hex'));
    return master && derive(master, purpose, 32);
  }

  /** Version 1 used the master key itself and did not say which. */
  version1(): Iterable<Buffer> {
    return this.#masters.values();
  }
}

/** No configured key opens the value, or it was altered or belongs elsewhere. Safe to log. */
export class CannotOpen extends Error {}

/**
 * AES-256-GCM. Output: version(1) | key ID(8) | nonce(12) | tag(16) | ciphertext.
 * The header and `context` are authenticated, so a sealed value copied to another
 * row won't open.
 */
export function seal(keys: Keyring, purpose: Purpose, plaintext: string, context: string): Buffer {
  const { header } = keys;
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.key(header.subarray(1), purpose)!, nonce);
  cipher.setAAD(Buffer.concat([header, Buffer.from(context)]));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([header, nonce, cipher.getAuthTag(), body]);
}

export function open(keys: Keyring, purpose: Purpose, sealed: Buffer, context: string): string {
  if (sealed[0] === 1) {
    for (const key of keys.version1()) {
      const value = decrypt(key, sealed.subarray(1), Buffer.from(context));
      if (value !== undefined) return value;
    }
    throw new CannotOpen('sealed value (version 1) does not open with any configured key');
  }
  if (sealed[0] !== VERSION) throw new CannotOpen('unknown sealed value version');
  const header = sealed.subarray(0, HEADER_BYTES);
  const id = header.subarray(1);
  const key = keys.key(id, purpose);
  if (!key) throw new CannotOpen(`sealed with a key that is not configured (key ID ${id.toString('hex')})`);
  const value = decrypt(key, sealed.subarray(HEADER_BYTES), Buffer.concat([header, Buffer.from(context)]));
  if (value === undefined) throw new CannotOpen('sealed value was altered or belongs elsewhere');
  return value;
}

/** `box`: nonce(12) | tag(16) | ciphertext. Undefined when it does not authenticate. */
function decrypt(key: Buffer, box: Buffer, aad: Buffer): string | undefined {
  if (box.length < 28) return undefined;
  const decipher = createDecipheriv('aes-256-gcm', key, box.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(box.subarray(12, 28));
  const body = decipher.update(box.subarray(28));
  try {
    return Buffer.concat([body, decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

export const sha256 = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();
export const randomToken = (): string => randomBytes(32).toString('base64url');
