import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = '# keep this comment\nssh: machine\nstore: store.example.net:5432\nworkers: {}\n';
const flags = ['test', '--size', 's-2vcpu-2gb', '--region', 'nyc1', '--ssh-key', '123'];
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'digitalocean-'));
  roots.push(root);
  for (const dir of [
    'examples/digitalocean',
    'scripts',
    'bin',
    'config/proof/machines',
    'state/proof/machines/test',
  ])
    mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(
    new URL('../examples/digitalocean/create-host.ts', import.meta.url),
    join(root, 'examples/digitalocean/create-host.ts'),
  );
  symlinkSync(
    new URL('../scripts/linux-host-settings.ts', import.meta.url).pathname,
    join(root, 'scripts/linux-host-settings.ts'),
  );
  const file = join(root, 'config/proof/machines/test.yaml');
  const pin = join(root, 'state/proof/machines/test/known_hosts');
  writeFileSync(file, source, { mode: 0o600 });
  writeFileSync(pin, 'old pin');
  writeFileSync(join(root, 'state/proof/machines/test/credential'), 'keep');
  const cloud = join(root, 'cloud.json');
  const log = join(root, 'events.jsonl');
  const droplet = {
    id: 42,
    name: 'test',
    size_slug: 's-1vcpu-1gb',
    region: { slug: 'sfo3' },
    networks: {
      v4: [
        { type: 'private', ip_address: '10.0.0.1' },
        { type: 'public', ip_address: '192.0.2.42' },
      ],
    },
  };
  const initial = {
    droplets: [] as (typeof droplet)[],
    firewalls: [] as {
      id: string;
      name: string;
      droplet_ids?: number[];
      inbound_rules?: unknown[];
    }[],
    sizes: [{ slug: 's-2vcpu-2gb', price_hourly: 0.01786, price_monthly: 12 }],
    fail: '',
    scans: 0,
    nextId: 42,
  };
  const save = (state = initial) => writeFileSync(cloud, JSON.stringify(state));
  const state = (): typeof initial => JSON.parse(readFileSync(cloud, 'utf8'));
  save();
  const fake = `#!${process.execPath} --no-env-file
import {readFileSync, writeFileSync, appendFileSync, existsSync} from 'node:fs';
const root = process.env.FAKE_ROOT;
const state = JSON.parse(readFileSync(root+'/cloud.json','utf8'));
const args = process.argv.slice(2);
const command = process.argv[1].split('/').at(-1);
appendFileSync(root+'/events.jsonl', JSON.stringify({command,args,pin:existsSync(root+'/state/proof/machines/test/known_hosts'),settings:readFileSync(root+'/config/proof/machines/test.yaml','utf8')})+'\\n');
const save = () => writeFileSync(root+'/cloud.json',JSON.stringify(state));
if(command==='linux-host.ts') process.exit(state.fail==='add' ? 7 : 0);
if(command==='ssh-keyscan') {
  state.scans++; save();
  if(state.scans===1) { console.error('not ready'); process.exit(1); }
  if(state.scans===3) process.exit(0);
  console.log('192.0.2.42 ssh-ed25519 fake'); process.exit(state.scans===2 ? 1 : 0);
}
const op = args.slice(0,3).join(' ');
if(op==='compute size list') console.log(JSON.stringify(state.sizes));
else if(op==='compute droplet list') console.log(JSON.stringify(state.droplets));
else if(op==='compute firewall list') console.log(JSON.stringify(state.firewalls));
else if(op==='compute droplet create') {
  state.droplets.push({...${JSON.stringify(droplet)}, id:state.nextId}); save();
  if(state.fail==='create') { console.error('create failed after allocation'); process.exit(4); }
  console.log(JSON.stringify(state.droplets));
} else if(op==='compute firewall create' || op==='compute firewall update') {
  if(state.fail==='firewall') { console.error('firewall failed'); process.exit(5); }
  if(op.endsWith('create')) state.firewalls.push({id:'fw-1',name:'proof-test'});
  else if(!state.firewalls.some(firewall=>firewall.id===args[3])) { console.error('unknown firewall '+args[3]); process.exit(6); }
  save(); console.log(JSON.stringify(state.firewalls));
} else { console.error('unexpected fake command '+args.join(' ')); process.exit(99); }
`;
  for (const path of ['bin/doctl', 'bin/ssh-keyscan', 'scripts/linux-host.ts']) {
    writeFileSync(join(root, path), fake);
    chmodSync(join(root, path), 0o755);
  }
  const events = (): { command: string; args: string[]; pin: boolean; settings: string }[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  async function run(options: { answer?: string; args?: string[] } = {}) {
    const cmd = [
      process.execPath,
      '--no-env-file',
      join(root, 'examples/digitalocean/create-host.ts'),
      ...(options.args ?? [...flags, '--yes']),
    ];
    const env = {
      PATH: `${root}/bin:${process.env.PATH}`,
      HOME: root,
      XDG_CONFIG_HOME: `${root}/config`,
      XDG_STATE_HOME: `${root}/state`,
      FAKE_ROOT: root,
    };
    if (options.answer !== undefined) {
      let out = '';
      let question = '';
      const child = Bun.spawn(cmd, {
        cwd: root,
        env,
        terminal: {
          data(terminal, bytes) {
            out += Buffer.from(bytes).toString();
            if (!question && out.includes('[y/N]')) {
              question = out;
              terminal.write(`${options.answer}\n`);
            }
          },
        },
      });
      const code = await child.exited;
      child.terminal?.close();
      return { code, out, question };
    }
    const child = Bun.spawn(cmd, {
      cwd: root,
      env,
      stdin: new Blob(['yes\n']),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out: out + err, question: '' };
  }
  return { root, file, pin, droplet, save, state, events, run };
}

for (const terminal of [true, false])
  test(`creates a host and delegates after SSH is ready (${terminal ? 'terminal' : '--yes'})`, async () => {
    const f = fixture();
    const r = await f.run(terminal ? { args: flags, answer: 'yes' } : {});
    expect(r.code, r.out).toBe(0);
    if (terminal) {
      expect(r.question).toContain('$0.01786/hour, $12/month');
    }
    const events = f.events();
    const create = events.filter((e) => e.args.slice(0, 3).join(' ') === 'compute droplet create');
    expect(create).toHaveLength(1);
    expect(create[0]?.args).toEqual([
      'compute',
      'droplet',
      'create',
      'test',
      '--image',
      'ubuntu-24-04-x64',
      '--size',
      's-2vcpu-2gb',
      '--region',
      'nyc1',
      '--ssh-keys',
      '123',
      '--wait',
      '--output',
      'json',
    ]);
    expect(f.state().firewalls).toHaveLength(1);
    expect(events.filter((e) => e.command === 'ssh-keyscan')).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({
      command: 'linux-host.ts',
      args: ['add', 'test'],
      pin: false,
      settings: source.replace('ssh: machine', 'ssh: 192.0.2.42'),
    });
    expect(events.filter((e) => e.command === 'ssh-keyscan').every((e) => !e.pin)).toBe(true);
    expect(statSync(f.file).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(f.root, 'state/proof/machines/test/credential'), 'utf8')).toBe('keep');
  });

test('consent shows prices and refusal creates nothing', async () => {
  const f = fixture();
  for (const options of [
    { args: flags, answer: 'no' },
    { args: flags, answer: '' },
    { args: flags, answer: '\u0004' },
    { args: flags },
    { args: ['test', '--yes'] },
    { args: [...flags, '--unknown'] },
  ]) {
    const r = await f.run(options);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toMatch(/declined|terminal|usage/);
  }
  const state = f.state();
  state.sizes = [];
  f.save(state);
  const missing = await f.run();
  expect(missing.code).not.toBe(0);
  expect(missing.out).toContain('size');
  expect(f.events().every((e) => e.command === 'doctl' && e.args[2] === 'list')).toBe(true);
  expect(readFileSync(f.file, 'utf8')).toBe(source);
  expect(readFileSync(f.pin, 'utf8')).toBe('old pin');
});

test('reuses a droplet and reconciles its firewall across retries and replacement', async () => {
  const f = fixture();
  const state = f.state();
  state.droplets = [f.droplet];
  f.save(state);
  const first = await f.run({ args: flags, answer: 'yes' });
  expect(first.code, first.out).toBe(0);
  expect(first.question).toContain('42');
  expect(first.question).toContain('s-1vcpu-1gb');
  expect(first.question).toContain('sfo3');
  expect(first.question).toContain('reuse');
  expect(readFileSync(f.pin, 'utf8')).toBe('old pin');
  const next = f.state();
  next.firewalls = [
    {
      id: 'fw-1',
      name: 'proof-test',
      droplet_ids: [9],
      inbound_rules: [{ protocol: 'tcp', ports: '80' }],
    },
  ];
  f.save(next);
  expect((await f.run()).code).toBe(0);
  const replacement = f.state();
  replacement.droplets = [];
  replacement.nextId = 84;
  f.save(replacement);
  expect((await f.run()).code).toBe(0);
  const events = f.events();
  expect(events.filter((e) => e.args[1] === 'droplet' && e.args[2] === 'create')).toHaveLength(1);
  const firewalls = events.filter((e) => e.args[1] === 'firewall' && e.args[2] !== 'list');
  expect(firewalls.map((e) => e.args[2])).toEqual(['create', 'update', 'update']);
  for (const [index, e] of firewalls.entries()) {
    if (e.args[2] === 'update') expect(e.args[3]).toBe('fw-1');
    const value = (flag: string) => e.args[e.args.indexOf(flag) + 1];
    expect(value('--name')).toBe('proof-test');
    expect(value('--droplet-ids')).toBe(index === 2 ? '84' : '42');
    expect(value('--inbound-rules')).toBe(
      'protocol:tcp,ports:22,address:0.0.0.0/0 protocol:tcp,ports:22,address:::/0',
    );
    for (const protocol of ['tcp', 'udp', 'icmp'])
      for (const address of ['0.0.0.0/0', '::/0'])
        expect(value('--outbound-rules')).toContain(
          `protocol:${protocol},${protocol === 'icmp' ? '' : 'ports:all,'}address:${address}`,
        );
  }
  expect(existsSync(f.pin)).toBe(false);
});

test('a failed allocated host reports billing and deletion, then retries', async () => {
  for (const failure of ['create', 'firewall', 'add']) {
    const f = fixture();
    const state = f.state();
    state.fail = failure;
    f.save(state);
    const red = await f.run();
    expect(existsSync(f.pin)).toBe(false);
    expect(red.code).not.toBe(0);
    expect(red.out).toContain(failure);
    expect(red.out).toContain('test');
    expect(red.out).toContain('still being billed');
    expect(red.out).toContain(
      `doctl compute droplet delete ${failure === 'create' ? 'test' : '42'}`,
    );
    const retry = f.state();
    retry.fail = '';
    f.save(retry);
    expect((await f.run()).code).toBe(0);
    expect(
      f.events().filter((e) => e.args[1] === 'droplet' && e.args[2] === 'create'),
    ).toHaveLength(1);
    expect(f.events().some((e) => e.args.includes('delete'))).toBe(false);
  }
});

test('reuse keeps its pin on failure; invalid settings and ambiguous inventory fail loudly', async () => {
  const f = fixture();
  const state = f.state();
  state.droplets = [f.droplet];
  state.fail = 'add';
  f.save(state);
  expect((await f.run()).code).not.toBe(0);
  expect(f.events().at(-1)?.pin).toBe(true);
  expect(readFileSync(f.pin, 'utf8')).toBe('old pin');
  state.droplets.push(f.droplet);
  f.save(state);
  expect((await f.run()).out).toContain('multiple');
  writeFileSync(f.file, 'invalid: settings');
  const before = f.events().length;
  expect((await f.run()).code).not.toBe(0);
  expect(f.events()).toHaveLength(before);
});
