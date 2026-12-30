#!/usr/bin/env -S bun --no-env-file
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { name, settings } from '../../scripts/linux-host-settings';

type Droplet = {
  id: number;
  name: string;
  size_slug: string;
  region: { slug: string };
  networks: { v4: { type: string; ip_address: string }[] };
};
type Firewall = { id: string; name: string };
type Size = { slug: string; price_hourly: number; price_monthly: number };

async function command(args: string[]) {
  const child = Bun.spawn(args, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}
async function cloud<T>(args: string[]): Promise<T[]> {
  const result = await command(['doctl', 'compute', ...args, '--output', 'json']);
  if (result.code) throw new Error(`doctl ${args.join(' ')}: ${result.err || result.out}`);
  const data: unknown = JSON.parse(result.out);
  if (!Array.isArray(data)) throw new Error(`doctl ${args.join(' ')}: expected a JSON array`);
  return data;
}
function unique<T extends { name: string }>(items: T[], target: string) {
  const matches = items.filter((item) => item.name === target);
  if (matches.length > 1) throw new Error(`multiple resources named ${target}; resolve them first`);
  return matches[0];
}
function firewallRules(machine: string, id: number) {
  return [
    '--name',
    `proof-${machine}`,
    '--droplet-ids',
    String(id),
    '--inbound-rules',
    ['0.0.0.0/0', '::/0'].map((address) => `protocol:tcp,ports:22,address:${address}`).join(' '),
    '--outbound-rules',
    ['tcp', 'udp', 'icmp']
      .flatMap((protocol) =>
        ['0.0.0.0/0', '::/0'].map(
          (address) =>
            `protocol:${protocol},${protocol === 'icmp' ? '' : 'ports:all,'}address:${address}`,
        ),
      )
      .join(' '),
  ];
}

let billed: string | undefined;
let machine: string | undefined;
try {
  const usage = 'usage: create-host.ts <name> --size <slug> --region <slug> --ssh-key <id> [--yes]';
  const args = process.argv.slice(2);
  machine = args.shift();
  if (!machine) throw new Error(usage);
  name(machine);
  const options = new Map<string, string>();
  let yes = false;
  while (args.length) {
    const flag = args.shift();
    if (flag === '--yes' && !yes) {
      yes = true;
      continue;
    }
    const value = args.shift();
    if (
      !flag ||
      !['--size', '--region', '--ssh-key'].includes(flag) ||
      options.has(flag) ||
      !value ||
      !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(value)
    )
      throw new Error(usage);
    options.set(flag, value);
  }
  const size = options.get('--size');
  const region = options.get('--region');
  const key = options.get('--ssh-key');
  if (!size || !region || !key) throw new Error(usage);
  const file = join(
    process.env.XDG_CONFIG_HOME || join(process.env.HOME || '', '.config'),
    'proof/machines',
    `${machine}.yaml`,
  );
  const pin = join(
    process.env.XDG_STATE_HOME || join(process.env.HOME || '', '.local/state'),
    'proof/machines',
    machine,
    'known_hosts',
  );
  const source = readFileSync(file, 'utf8');
  settings(source);
  if ((source.match(/^ssh:.*$/gm) ?? []).length !== 1)
    throw new Error('settings need exactly one top-level ssh: line');
  const sizes = await cloud<Size>(['size', 'list']);
  const price = sizes.find((item) => item.slug === size);
  if (
    !price ||
    ![price.price_hourly, price.price_monthly].every(
      (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
    )
  )
    throw new Error(`size ${size} is not listed with usable hourly and monthly prices`);
  let droplet = unique(await cloud<Droplet>(['droplet', 'list']), machine);
  if (droplet) billed = String(droplet.id);
  const proposal = droplet
    ? `reuse ${machine} (${droplet.id}), size ${droplet.size_slug}, region ${droplet.region.slug}; no new droplet will be bought`
    : `create ${machine}, size ${size}, region ${region}: $${price.price_hourly}/hour, $${price.price_monthly}/month`;
  console.log(proposal);
  if (!yes) {
    if (!process.stdin.isTTY)
      throw new Error('a terminal is required for consent; use --yes to authorize creation');
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    let answer = '';
    try {
      process.stdout.write('Proceed? [y/N] ');
      for await (const line of prompt) {
        answer = line;
        break;
      }
    } finally {
      prompt.close();
    }
    if (!/^(y|yes)$/i.test(answer.trim())) throw new Error('creation declined');
  }
  if (!droplet) {
    rmSync(pin, { force: true });
    billed = machine;
    const created = await cloud<Droplet>([
      'droplet',
      'create',
      machine,
      '--image',
      'ubuntu-24-04-x64',
      '--size',
      size,
      '--region',
      region,
      '--ssh-keys',
      key,
      '--wait',
    ]);
    droplet = unique(created, machine);
    if (!droplet) throw new Error('create did not return the requested droplet');
    billed = String(droplet.id);
  }
  const firewall = unique(await cloud<Firewall>(['firewall', 'list']), `proof-${machine}`);
  await cloud<Firewall>([
    'firewall',
    ...(firewall ? ['update', firewall.id] : ['create']),
    ...firewallRules(machine, droplet.id),
  ]);
  const address = droplet.networks.v4.find((network) => network.type === 'public')?.ip_address;
  if (!address) throw new Error('droplet has no public IPv4 address');
  const updated = source.replace(/^ssh:.*$/m, `ssh: ${address}`);
  if (settings(updated).ssh !== address) throw new Error('settings address rewrite failed');
  writeFileSync(file, updated);
  const deadline = Date.now() + 180_000;
  while (true) {
    const scan = await command(['ssh-keyscan', '-T', '5', address]);
    if (scan.code === 0 && scan.out.trim()) break;
    if (Date.now() >= deadline)
      throw new Error(`SSH did not answer at ${address}: ${scan.err || scan.out}`);
    await Bun.sleep(1000);
  }
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      new URL('../../scripts/linux-host.ts', import.meta.url).pathname,
      'add',
      machine,
    ],
    { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
  );
  const code = await child.exited;
  if (code) throw new Error(`linux-host add ${machine} exited ${code}`);
} catch (error) {
  console.error(`create-host: ${(error as Error).message}`);
  if (billed)
    console.error(
      `Droplet ${machine} (${billed}) is still being billed. After scripts/linux-host.ts remove ${machine}, delete it with: doctl compute droplet delete ${billed}`,
    );
  process.exitCode = 1;
}
