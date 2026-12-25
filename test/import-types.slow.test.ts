import { expect, test } from 'bun:test';
import { importsFixture } from './support/imports';

const { task, fixture, check, state, plan } = importsFixture();

test('type-only edges enter the key independently of computed-call guards', () => {
  const r = fixture(
    { a: task('src/a.ts') },
    {
      'src/a.ts': "import type { T } from /* comment */ './types';",
      'src/types.ts': "export type { T } from './more';",
      'src/more.ts': "import { type X } from './last'; export type T = X;",
      'src/last.ts': 'export type X = number;',
    },
  );
  const a = r.git('rev-parse', 'HEAD');
  const b = r.commit({ 'src/last.ts': 'export type X = string;' });
  const c = r.commit({ other: 'b' });
  check(r, [
    ['types', a, b, ['a']],
    ['other', b, c, []],
  ]);
});

test('import-looking strings and templates add no edges', () => {
  const codes = [
    ...["'", '"', '`'].flatMap((quote) =>
      ['import', 'require'].flatMap((call) =>
        ["'./decoy'", 'name'].map(
          (arg) => `const s = ${quote}${call}(${arg.replaceAll(quote, `\\${quote}`)})${quote};`,
        ),
      ),
    ),
    "const s = `line one\nimport('./decoy')\nrequire(name)`;",
    "// import('./decoy')\n/* require('./decoy') */",
    `const s = \`await import(\${JSON.stringify(path)})\`;`,
    String.raw`const s = 'it\'s import("./decoy")';`,
    "const s = `escaped \\` import('./decoy')`;",
    `const s = \`\${await import(name)}\`;`,
    "const s = 'a \\\nimport(name)';",
    `const s = "from './missing'";`,
    "const s = `import { T } from './missing'`;",
    "const s = `import type { T } from './missing'`;",
    "const s = `import { T } from './decoy'`;",
    "const s = `export type { T } from './decoy'`;",
    "const a = 'taken from'; const r = /\\d/; const b = 'x';",
    `const p = <p title="pick from" className={\`x \${y}\`} id="z" />;`,
  ];
  const r = fixture(
    Object.fromEntries(codes.map((_, i) => [`case${i}`, task(`src/case${i}.tsx`)])),
    {
      ...Object.fromEntries(codes.map((code, i) => [`src/case${i}.tsx`, code])),
      'src/decoy.ts': 'export type T = number;',
    },
  );
  const env = state();
  const before = plan(r, env);
  for (const row of before) {
    expect(row.reason).toBe('no proof for key');
    expect(row.key).toMatch(/^[a-f0-9]{64}$/);
  }
  r.commit({ 'src/decoy.ts': 'export type T = string;' });
  expect(plan(r, env)).toEqual(before);
});

test('type-only forms keep edges without breaking type identifiers or aliases', () => {
  const codes = [
    "await import('./leaf?tag');",
    `await import(\`./leaf?case=\${n}\`);`,
    "await import('@ws/lib?tag');",
    "export type A = import('./leaf').T;",
    `const s = \`\${import('./leaf')}\`;`,
    `const s = \`\${require('./leaf')}\`;`,
    `const s = \`a \${x ? \`b\` : 'c'} d\`; export type A = import('./leaf').T;`,
    "const c = (s: string) => s.replace(/\\/*$/, '');\nexport type A = import('./leaf').T;",
    "const p = <p>it's text</p>;\nexport type A = import('./leaf').T;",
    "const p = <p>it's \\\n</p>; export type A = import('./leaf').T;",
    "const c = /`/;\nexport type A = import('./leaf').T;",
    "import type { T } from './leaf';",
    "import type T from './leaf';",
    "import type * as T from './leaf';",
    "import { type T } from './leaf';",
    "import {\n  type T,\n  type U,\n} from './leaf';",
    "import /* c */ type /* c */ { T } from './leaf';",
    "export type { T } from './leaf';",
    "export type * from './leaf';",
    "export type * as T from './leaf';",
    "export { type T } from './leaf';",
    "import type from './leaf';",
    "import type, { a } from './leaf';",
    "import { type } from './leaf';",
    "import { type as a } from './leaf';",
    "export { type } from './leaf';",
    "import d from './leaf' with { type: 'json' };",
    "export type A = number\nimport './leaf';",
    "import './leaf'; function f() { type L<T> = T; }",
    'import type { T } from "./leaf"; const s = `import type X from "./missing"`;',
    "import type { Größe } from './leaf';",
    "import type Größe from './leaf';",
    "import { type Größe } from './leaf';",
    `export {\n${'  /** doc */\n  a,\n'.repeat(30)}};\nexport type { T } from './leaf';`,
  ];
  const r = fixture(
    Object.fromEntries(codes.map((_, i) => [`case${i}`, task(`src/case${i}.tsx`)])),
    {
      ...Object.fromEntries(codes.map((code, i) => [`src/case${i}.tsx`, code])),
      'package.json': '{"name":"root","workspaces":["packages/*"]}',
      'packages/lib/package.json': '{"name":"@ws/lib","main":"../../src/leaf.ts"}',
      'src/leaf.ts':
        '#!/usr/bin/env bun\nexport type T = number; export type U = T; export default 1;',
    },
  );
  const env = state();
  const before = plan(r, env);
  for (const row of before) {
    expect(row.reason).toBe('no proof for key');
    expect(row.key, codes[Number(row.task.slice(4))]).toMatch(/^[a-f0-9]{64}$/);
  }
  r.commit({
    'src/leaf.ts':
      '#!/usr/bin/env bun\nexport type T = string; export type U = T; export default 2;',
  });
  for (const [i, row] of plan(r, env).entries()) {
    expect(row.key, codes[i] + row.reason).toMatch(/^[a-f0-9]{64}$/);
    expect(row.key, codes[i]).not.toBe(before[i]?.key);
  }
});
