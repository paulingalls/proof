import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SQL } from 'bun';

const guide = 'docs/store.md#two-roles-an-owner-and-everyday-logins';
export async function owner(base: string) {
  const file = join(base, 'proof/store-owner');
  let url: URL;
  try {
    url = new URL(readFileSync(file, 'utf8').split('\n')[0] ?? '');
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error();
  } catch {
    throw new Error(`login: cannot read a Postgres URL from ${file}; see ${guide}`);
  }
  const sql = new SQL(url.href, { max: 1 });
  try {
    const roles = await sql`SELECT 1 FROM pg_roles WHERE rolname = 'proof_client'`;
    if (!roles.length) throw new Error();
  } catch {
    await sql.close();
    throw new Error(`login: store-owner must reach a store with proof_client; see ${guide}`);
  }
  return { sql, url };
}

const mark = 'made by scripts/linux-host';
/** Hosts set up by hand use proof_<name> logins too; taking one over would cut off a live host. */
export async function exists(sql: SQL, machine: string) {
  const role = `proof_${machine}`;
  const [found] =
    await sql`SELECT shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE rolname = ${role}`;
  if (found && found.note !== mark)
    throw new Error(
      `login: the store login ${role} was not made by this command; choose another machine name`,
    );
  return Boolean(found);
}

export async function login(
  sql: SQL,
  url: URL,
  machine: string,
  endpoint: string,
  state: string,
  installed: boolean,
) {
  const found = await exists(sql, machine);
  if (installed) return '';
  const role = `proof_${machine}`;
  const file = join(state, 'login');
  if (!existsSync(file)) {
    if (found)
      throw new Error('login: role exists without a recoverable credential; run remove first');
    const credential = new URL(url.href);
    credential.username = role;
    credential.password = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    credential.search = '';
    credential.hash = '';
    const [host, port] = endpoint.split(':');
    credential.hostname = host ?? '';
    credential.port = port ?? '';
    writeFileSync(`${file}.new`, `${credential.href}\n`, { mode: 0o600 });
    renameSync(`${file}.new`, file);
  }
  const pending = readFileSync(file, 'utf8').trim();
  const credential = URL.parse(pending);
  if (
    !credential ||
    credential.username !== role ||
    `${credential.hostname}:${credential.port || '5432'}` !== endpoint ||
    credential.pathname !== url.pathname ||
    !/^[a-f0-9]{64}$/.test(credential.password)
  )
    throw new Error(`login: invalid recovery credential in ${file}`);
  if (!found) {
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${credential.password}'`);
        await tx.unsafe(`COMMENT ON ROLE "${role}" IS '${mark}'`);
        await tx.unsafe(`GRANT proof_client TO "${role}"`);
      });
    } catch {
      throw new Error(`login: store-owner could not create the machine login; see ${guide}`);
    }
  }
  return pending;
}

export function installed(state: string) {
  rmSync(join(state, 'login'), { force: true });
}

export async function revoke(sql: SQL, machine: string) {
  const role = `proof_${machine}`;
  if (!(await exists(sql, machine))) return false;
  try {
    await sql.unsafe(`DROP ROLE "${role}"`);
  } catch {
    throw new Error(
      'login: could not drop machine role; check store-owner rights and role dependencies',
    );
  }
  return true;
}
