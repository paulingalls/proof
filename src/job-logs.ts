import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { statePath } from './config';
import type { Job } from './jobs';

/** What a job that is not green sends to its poster: a log file, under a line saying whose it is. */
export type PostedLog = { heading?: string; path?: string; error?: string };

const byteCap = 65536;
const marker = '[log tail cut]\n';
const identityPath = () => join(statePath(), 'job-logs', 'private.pem');
const publicPem = (key: ReturnType<typeof createPrivateKey>) =>
  createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();

/** This host's key for reading log tails, made on first use. */
export function logPublicKey() {
  const directory = join(statePath(), 'job-logs');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    return publicPem(createPrivateKey(readFileSync(identityPath())));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  try {
    writeFileSync(identityPath(), privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return publicPem(createPrivateKey(readFileSync(identityPath())));
}

export function postedLogTail(path: string) {
  const fd = openSync(path, 'r');
  let bytes: Buffer;
  let cut: boolean;
  try {
    const size = fstatSync(fd).size;
    bytes = Buffer.alloc(Math.min(size, byteCap + 4));
    const count = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    bytes = bytes.subarray(0, count);
    cut = size > count;
  } finally {
    closeSync(fd);
  }
  let start = 0;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  const text = bytes.subarray(start).toString('utf8');
  const lines = text.replace(/\n$/, '').split('\n');
  cut ||= lines.length > 200 || Buffer.byteLength(text) + (text.endsWith('\n') ? 0 : 1) > byteCap;
  if (!cut) return { text, cut };
  let suffix = lines.slice(-199).join('\n') + (text.endsWith('\n') ? '\n' : '');
  const budget = byteCap - Buffer.byteLength(marker) - (suffix.endsWith('\n') ? 0 : 1);
  bytes = Buffer.from(suffix);
  start = Math.max(0, bytes.length - budget);
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  suffix = bytes.subarray(start).toString('utf8');
  return { text: marker + suffix, cut };
}

const fingerprint = (publicKey: string) => createHash('sha256').update(publicKey).digest('hex');

/** `key` is the poster's; `readers` holds the same secret for each other registered host. */
export function encryptJobTail(
  publicKey: string,
  readers: string[],
  tail: { text: string; cut: boolean },
) {
  const secret = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(tail), 'utf8'), cipher.final()]);
  const wrap = (key: string) =>
    publicEncrypt({ key, oaepHash: 'sha256' }, secret).toString('base64');
  return JSON.stringify({
    key: wrap(publicKey),
    readers: Object.fromEntries(readers.map((reader) => [fingerprint(reader), wrap(reader)])),
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  });
}

export function prepareJobTail(
  job: Job,
  policy: 'local' | undefined,
  readers: string[],
  retained?: PostedLog,
) {
  if (policy === 'local') return { reason: 'local', path: retained?.path };
  if (!job.log_public_key) return { reason: 'no-key' };
  if (retained?.error) throw new Error(`posted job log capture failed: ${retained.error}`);
  if (!retained?.path && !retained?.heading) return { reason: 'no-capture' };
  const tail = retained.path ? postedLogTail(retained.path) : { text: '', cut: false };
  if (retained.heading) tail.text = `${retained.heading}\n${tail.text}`;
  return { payload: encryptJobTail(job.log_public_key, readers, tail) };
}

const unregistered =
  'no log to show: this host was not registered when the task failed; posting or working registers it';

export async function readAndDecryptJobTail(
  job: Job,
): Promise<{ state: 'text' | 'unavailable'; text: string }> {
  const unavailable = (text: string) => ({ state: 'unavailable' as const, text });
  if (!job.tail_payload) {
    if (job.tail_reason === 'local')
      return unavailable(
        `task keeps its log on the worker ${job.finishing_host}: ${job.tail_path ?? 'no retained path'}`,
      );
    if (job.tail_reason === 'expired') return unavailable('log tail expired after 7 days');
    const reason = !job.log_public_key
      ? 'job was posted without a log key'
      : job.lease_lapses >= 3
        ? 'three lapsed leases; no worker result'
        : 'worker had no retained task log';
    return unavailable(`no log reached the store: ${reason}`);
  }
  let privateKey: ReturnType<typeof createPrivateKey>;
  try {
    privateKey = createPrivateKey(readFileSync(identityPath()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return unavailable(unregistered);
  }
  const envelope = JSON.parse(job.tail_payload);
  const own = publicPem(privateKey);
  const wrapped = own === job.log_public_key ? envelope.key : envelope.readers?.[fingerprint(own)];
  if (!wrapped) return unavailable(unregistered);
  const secret = privateDecrypt(
    { key: privateKey, oaepHash: 'sha256' },
    Buffer.from(wrapped, 'base64'),
  );
  const decipher = createDecipheriv('aes-256-gcm', secret, Buffer.from(envelope.nonce, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ]);
  const tail = JSON.parse(plaintext.toString('utf8'));
  if (typeof tail.text !== 'string' || typeof tail.cut !== 'boolean')
    throw new Error('invalid posted log tail');
  return { state: 'text', text: tail.text || '[empty task log]' };
}
