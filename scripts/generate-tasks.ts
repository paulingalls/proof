// One task per slow test file, so a red or an edited support file reruns only what it touches.
import { join } from 'node:path';

const out = process.env.PROOF_DECLARATIONS;
if (!out) throw new Error('PROOF_DECLARATIONS is unset: run through proof');

// Files a test reads without importing them.
const reads: Record<string, string[]> = { doctor: ['docs/store.md'] };

// Any Mac with the checkout and Bun can run the rest. Not linux: they have not run there.
const services = /support\/(postgres|work)'|\bdocker\b/i;

const tasks: Record<string, unknown> = {};
for (const file of [...new Bun.Glob('test/*.slow.test.ts').scanSync('.')].sort()) {
  const name = file.slice('test/'.length, -'.slow.test.ts'.length);
  const local = services.test(await Bun.file(file).text());
  tasks[`slow:${name}`] = {
    run: `scripts/guarded --timeout 600 --max-gb 8 -- bun test --timeout=60000 ${file}`,
    links: ['node_modules'],
    inputs: [
      { 'imports-of': file },
      // Tests run the CLI as a child process, which no import shows.
      'src/**',
      'scripts/guarded',
      'package.json',
      'tsconfig.json',
      ...(reads[name] ?? []),
    ],
    sets: ['push'],
    ...(local ? {} : { platforms: ['darwin'] }),
  };
}
for (const name of Object.keys(reads))
  if (!tasks[`slow:${name}`]) throw new Error(`no slow test file for '${name}'`);
await Bun.write(join(out, 'slow.yaml'), JSON.stringify({ tasks }, null, 2));
