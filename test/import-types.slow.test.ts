import { expect, test } from 'bun:test';
import { importsFixture } from './support/imports';

const { task, fixture, check, state, plan } = importsFixture();

test('types opt-in follows transitive edges and preserves explicit-selection keys', () => {
  const r = fixture(
    {
      a: task('src/a.ts'),
      types: { run: 'true', inputs: [{ 'imports-of': 'src/a.ts', types: true }] },
    },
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
  const d = r.commit({ 'src/a.ts': "import type { T } from './types'; export {};" });
  check(r, [
    ['types', a, b, ['types']],
    ['other', b, c, []],
    ['entry', c, d, ['a', 'types']],
  ]);
  const before = plan(r).find((row) => row.task === 'types')?.key;
  const doc = JSON.parse(r.git('show', 'HEAD:proof.yaml'));
  doc.tasks.types.inputs = ['src/a.ts', 'src/types.ts', 'src/more.ts', 'src/last.ts'];
  r.commit({ 'proof.yaml': JSON.stringify(doc) });
  expect(plan(r).find((row) => row.task === 'types')?.key).toBe(before);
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
    ...['import', 'export'].flatMap((kind) =>
      ['./missing', './decoy'].flatMap((target) => {
        const code = `${kind} { type T } from '${target}';`;
        return [
          ...["'", '"', '`'].map(
            (quote) => `const s = ${quote}${code.replaceAll(quote, `\\${quote}`)}${quote};`,
          ),
          `// ${code}\n`,
          `/* ${code} */`,
        ];
      }),
    ),
    "const a = 'taken from'; const r = /\\d/; const b = 'x';",
    `const p = <p title="pick from" className={\`x \${y}\`} id="z" />;`,
  ];
  const r = fixture(
    Object.fromEntries(
      codes.flatMap((_, i) => [
        [`case${i}`, task(`src/case${i}.tsx`)],
        [`types${i}`, { run: 'true', inputs: [{ 'imports-of': `src/case${i}.tsx`, types: true }] }],
      ]),
    ),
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

test('whole-statement types stay out of runtime keys while inline types stay in', () => {
  const forms: [string, boolean][] = [
    ["await import('./leaf?tag');", true],
    [`await import(\`./leaf?case=\${n}\`);`, true],
    ["await import('@ws/lib?tag');", true],
    ["export type A = import('./leaf').T;", true],
    [`const s = \`\${import('./leaf')}\`;`, true],
    [`const s = \`\${require('./leaf')}\`;`, true],
    [`const s = \`a \${x ? \`b\` : 'c'} d\`; export type A = import('./leaf').T;`, true],
    ["const c = (s: string) => s.replace(/\\/*$/, '');\nexport type A = import('./leaf').T;", true],
    ["const p = <p>it's text</p>;\nexport type A = import('./leaf').T;", true],
    ["const p = <p>it's \\\n</p>; export type A = import('./leaf').T;", true],
    ["const c = /`/;\nexport type A = import('./leaf').T;", true],
    ["import type { T } from './leaf';", false],
    ["import type T from './leaf';", false],
    ["import type * as T from './leaf';", false],
    ["import { type T } from './leaf';", true],
    ["import {\n  type T,\n  type U,\n} from './leaf';", true],
    ["import /* c */ type /* c */ { T } from './leaf';", false],
    ["export type { T } from './leaf';", false],
    ["export type * from './leaf';", false],
    ["export type * as T from './leaf';", false],
    ["export { type T } from './leaf';", true],
    ["import type from './leaf';", true],
    ["import type, { a } from './leaf';", true],
    ["import { type } from './leaf';", true],
    ["import { type as a } from './leaf';", true],
    ["export { type } from './leaf';", true],
    ["import d from './leaf' with { type: 'json' };", true],
    ["export type A = number\nimport './leaf';", true],
    ["import './leaf'; function f() { type L<T> = T; }", true],
    ['import type { T } from "./leaf"; const s = `import type X from "./missing"`;', false],
    ["import type { Größe } from './leaf';", false],
    ["import type Größe from './leaf';", false],
    ["import { type Größe } from './leaf';", true],
    [`export {\n${'  /** doc */\n  a,\n'.repeat(30)}};\nexport type { T } from './leaf';`, false],
    ["export { type T as default } from './leaf';", true],
    ["export type { default as T } from './leaf';", false],
    ["import { type 'a-b' as T } from './leaf';", true],
    ['export { type "a-b" } from "./leaf";', true],
    ["export { type T as 'a-b' } from './leaf';", true],
    ["import type { 'a-b' as T } from './leaf';", false],
    ["export type * as 'a-b' from './leaf';", false],
    ["import { type T, v } from './leaf';", true],
    ["export { type T, v } from './leaf';", true],
  ];
  forms.push(
    ["import type T = require('./leaf');", false],
    ["import /* c */ type /* c */ T /* c */ = /* c */ require /* c */ ('./leaf');", false],
    ["import T = require('./leaf');", true],
    ["import type = require('./leaf');", true],
  );
  const codes = forms.map(([code]) => code);
  const r = fixture(
    Object.fromEntries(
      codes.flatMap((_, i) => [
        [`case${i}`, task(`src/case${i}.tsx`)],
        [`types${i}`, { run: 'true', inputs: [{ 'imports-of': `src/case${i}.tsx`, types: true }] }],
      ]),
    ),
    {
      ...Object.fromEntries(codes.map((code, i) => [`src/case${i}.tsx`, code])),
      'package.json': '{"name":"root","workspaces":["packages/*"]}',
      'packages/lib/package.json': '{"name":"@ws/lib","main":"../../src/leaf.ts"}',
      'src/leaf.ts':
        '#!/usr/bin/env bun\nexport type T = number; export type U = T; export default 1;',
    },
  );
  // check counts an undecidable task as RUN, so a selected row needs its own decidable key.
  for (const row of plan(r))
    expect(row.key, `${row.task}: ${row.reason}`).toMatch(/^[a-f0-9]{64}$/);
  const from = r.git('rev-parse', 'HEAD');
  const to = r.commit({
    'src/leaf.ts':
      '#!/usr/bin/env bun\nexport type T = string; export type U = T; export default 2;',
  });
  check(r, [
    [
      'syntax forms',
      from,
      to,
      forms.flatMap(([, selected], i) => [`types${i}`, ...(selected ? [`case${i}`] : [])]),
    ],
  ]);
});

test('runtime branches retain shared targets reached through a type branch', () => {
  const branches = [
    "import { v } from './shared';",
    "import './shared';",
    "import('./shared');",
    "export { v } from './shared';",
  ];
  const r = fixture(
    Object.fromEntries(branches.map((_, i) => [`case${i}`, task(`src/case${i}.ts`)])),
    {
      ...Object.fromEntries(
        branches.map((_, i) => [
          `src/case${i}.ts`,
          `import type { T } from './types'; import './branch${i}';`,
        ]),
      ),
      ...Object.fromEntries(branches.map((code, i) => [`src/branch${i}.ts`, code])),
      'src/types.ts': "export type { T } from './shared'; export type { U } from './only';",
      'src/shared.ts': 'export const v = 1; export type T = number;',
      'src/only.ts': 'export type U = number;',
    },
  );
  const a = r.git('rev-parse', 'HEAD');
  const b = r.commit({ 'src/shared.ts': 'export const v = 2; export type T = string;' });
  const c = r.commit({ 'src/only.ts': 'export type U = string;' });
  check(r, [
    ['shared', a, b, branches.map((_, i) => `case${i}`)],
    ['only', b, c, []],
  ]);
});

test.each(
  ['entry', 'resolved file', 'source text'].flatMap((shape) =>
    [false, true].map((typesFirst) => [shape, typesFirst] as const),
  ),
)('cache %s, types first: %s keeps selections independent', (shape, typesFirst) => {
  const typed = typesFirst ? 'a' : 'b';
  const runtime = typesFirst ? 'b' : 'a';
  const roots = shape === 'entry' ? ['src/a.ts', 'src/a.ts'] : ['src/a.ts', 'src/b.ts'];
  const entries = [
    [typed, { run: 'true', inputs: [{ 'imports-of': roots[0], types: true }] }],
    [runtime, task(roots[1] as string)],
  ] as const;
  const code = "import type { T } from './leaf';";
  const r = fixture(Object.fromEntries(typesFirst ? entries : [...entries].reverse()), {
    'src/a.ts': shape === 'resolved file' ? "import './shared';" : code,
    'src/b.ts': shape === 'resolved file' ? "import './shared';" : code,
    'src/shared.ts': code,
    'src/leaf.ts': 'export type T = number;',
  });
  const from = r.git('rev-parse', 'HEAD');
  const to = r.commit({ 'src/leaf.ts': 'export type T = string;' });
  check(r, [[`${shape}, types first: ${typesFirst}`, from, to, [typed]]]);
});

test('missing whole-statement and inline type targets respect the mode directly and transitively', () => {
  for (const inline of [false, true]) {
    for (const transitive of [false, true]) {
      for (const typesFirst of [false, true]) {
        const typed = typesFirst ? 'a-types' : 'b-types';
        const runtimeId = typesFirst ? 'b-runtime' : 'a-runtime';
        const entries = [
          [typed, { run: 'true', inputs: [{ 'imports-of': 'src/a.ts', types: true }] }],
          [runtimeId, task('src/a.ts')],
        ] as const;
        const r = fixture(Object.fromEntries(typesFirst ? entries : [...entries].reverse()), {
          'src/a.ts': `import ${inline ? '{ type T }' : 'type { T }'} from '${transitive ? './middle' : './missing'}';`,
          'src/middle.ts': `export ${inline ? '{ type T }' : 'type { T }'} from './missing';`,
        });
        const rows = plan(r);
        const runtime = rows.find((row) => row.task === runtimeId);
        if (!inline) {
          expect(runtime?.reason).toBe('no proof for key');
          expect(runtime?.key).toMatch(/^[a-f0-9]{64}$/);
        }
        const types = rows.find((row) => row.task === typed);
        for (const row of inline ? [types, runtime] : [types]) {
          expect(row?.key).toBeUndefined();
          for (const word of [
            'undecidable',
            transitive ? 'src/middle.ts' : 'src/a.ts',
            './missing',
          ])
            expect(row?.reason).toContain(word);
        }
      }
    }
  }
});
