import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import pkg from '../package.json';
import { type Generator, generate } from './generate';
import { dirtyPaths, type RefTree } from './git';
import { filePatterns, resolveDelivered, resolveUnkeyed } from './unkeyed';
import { workerDeclaration } from './worker-setup';
import { refuseDuplicateKeys } from './yaml-keys';

export type Input =
  | string
  | { generated: string }
  | { path: string; json: string[] }
  | { path: string; 'dotenv-keys': true }
  | { dotenv: string; exclude?: string[] }
  | { 'imports-of': string; 'python-path'?: string[]; types?: true }
  | { maestro: string };
export type Provider = { start: string; stop?: string; lane?: string; cores?: number };
export type Task = {
  run: string;
  inputs: Input[];
  generated?: [string, string][];
  env?: string[];
  keyed?: string[];
  unkeyed?: { has(path: string): boolean };
  superOnly?: Set<string>;
  delivered?: Map<string, string[]>;
  dimensions?: [string, string][];
  links?: string[];
  needs?: string[];
  sets?: string[];
  platforms?: ('darwin' | 'linux')[];
  lane?: string;
  carry?: boolean;
  timeout?: number;
  maxGb?: number;
  artifacts?: string[];
};

export function mapping(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${context}: expected a mapping`);
  }
  return value as Record<string, unknown>;
}

export function fields(value: Record<string, unknown>, allowed: string[], context: string) {
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name))
      throw new Error(
        `${context}: unknown field '${name}'. Running proof ${pkg.version}. Check proof --version against the proof dependency pin in package.json; run bun install if they differ.`,
      );
  }
}

export function text(value: unknown, context: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${context}: expected a nonempty string`);
  }
  return value;
}

function patterns(value: unknown, context: string): Input[] {
  if (!Array.isArray(value) || !value.length) {
    throw new Error(`${context}: inputs must be a nonempty list`);
  }
  return value.map((entry, index) => {
    const label = `${context} input ${index + 1} (quote '!' patterns)`;
    if (!entry || typeof entry !== 'object') return text(entry, label);
    const projection = mapping(entry, label);
    if ('generated' in projection) {
      fields(projection, ['generated'], label);
      return { generated: text(projection.generated, label) };
    }
    if ('maestro' in projection) {
      fields(projection, ['maestro'], label);
      return { maestro: text(projection.maestro, label) };
    }
    if ('imports-of' in projection) {
      fields(projection, ['imports-of', 'python-path', 'types'], label);
      const entry = text(projection['imports-of'], label);
      const input: Extract<Input, { 'imports-of': string }> = { 'imports-of': entry };
      if ('types' in projection) {
        if (projection.types !== true) throw new Error(`${label}: types must be true`);
        if (entry.endsWith('.py'))
          throw new Error(`${label}: types is not supported for .py entries`);
        input.types = true;
      }
      if (!('python-path' in projection)) return input;
      if (!entry.endsWith('.py')) throw new Error(`${label}: python-path needs a .py entry`);
      const roots = projection['python-path'];
      if (
        !Array.isArray(roots) ||
        !roots.length ||
        roots.some(
          (root) =>
            typeof root !== 'string' ||
            !root.trim() ||
            isAbsolute(root) ||
            (root !== '.' && root.split('/').some((p) => ['', '.', '..', '.git'].includes(p))),
        )
      )
        throw new Error(
          `${label}: python-path must be a nonempty list of repo-relative directories`,
        );
      return { ...input, 'python-path': roots };
    }
    if ('dotenv' in projection) {
      fields(projection, ['dotenv', 'exclude'], label);
      const path = text(projection.dotenv, `${label} dotenv`);
      if (path === 'dimension') throw new Error(`${label}: reserved dotenv '${path}'`);
      if (isAbsolute(path) || path.split('/').some((p) => ['', '.', '..', '.git'].includes(p)))
        throw new Error(`${label}: unsafe dotenv '${path}'`);
      if (
        'exclude' in projection &&
        (!Array.isArray(projection.exclude) || !projection.exclude.length)
      )
        throw new Error(`${label}: exclude must be a nonempty list`);
      const exclude = (projection.exclude as unknown[] | undefined)?.map((name) =>
        text(name, `${label} exclude name`),
      );
      return { dotenv: path, ...(exclude ? { exclude: [...new Set(exclude)].sort() } : {}) };
    }
    fields(projection, ['path', 'json', 'dotenv-keys'], label);
    if ('dotenv-keys' in projection) {
      if ('json' in projection) throw new Error(`${label}: use json or dotenv-keys, not both`);
      if (projection['dotenv-keys'] !== true) throw new Error(`${label}: dotenv-keys must be true`);
      return { path: text(projection.path, `${label} path`), 'dotenv-keys': true };
    }
    if (!Array.isArray(projection.json) || !projection.json.length) {
      throw new Error(`${label}: json must be a nonempty member list`);
    }
    return {
      path: text(projection.path, `${label} path`),
      json: projection.json.map((member) => text(member, `${label} json member`)),
    };
  });
}

function linkList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label}: links must be a list`);
  return [
    ...new Set(
      value.map((value) => {
        const path = text(value, `${label} link '${String(value)}'`);
        if (isAbsolute(path) || path.split('/').some((p) => ['', '.', '..', '.git'].includes(p)))
          throw new Error(`${label}: unsafe link '${path}'`);
        return path;
      }),
    ),
  ].sort();
}

export function declarationDocument(source: string, context: string, root: boolean) {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(source);
    refuseDuplicateKeys(source);
  } catch (error) {
    throw new Error(`${context}: ${error}`);
  }
  const doc = mapping(parsed, context);
  fields(
    doc,
    root
      ? [
          'worker',
          'generate',
          'version',
          'project',
          'inputs',
          'tasks',
          'include',
          'coverage',
          'exempt',
          'providers',
          'lanes',
          'dimensions',
          'unkeyed',
          'super-only',
          'delivered',
        ]
      : ['inputs', 'tasks', 'unkeyed', 'super-only', 'delivered', 'exempt'],
    context,
  );
  return doc;
}

export function workerRoot(tree: RefTree) {
  const context = `ref '${tree.ref}' proof.yaml`;
  const doc = declarationDocument(tree.read('proof.yaml'), context, true);
  if (doc.version !== 1) throw new Error(`${context}: version must be 1`);
  const project = text(doc.project, `${context} project`);
  const worker = 'worker' in doc ? workerDeclaration(doc.worker, tree, context) : undefined;
  return { project, worker };
}

export function declarations(tree: RefTree, working = false) {
  const sets = new Map<string, Input[]>();
  const tasks = new Map<string, Task>();
  const contexts = new Map<string, string>();
  const requested = new Map<string, string[]>();
  const unkeyed: unknown[] = [];
  const superOnly: unknown[] = [];
  const delivered: string[] = [];
  const exemptions = new Map<string, { reason: string; context: string }>();
  function read(path: string, root: boolean) {
    const context = `ref '${tree.ref}' ${path}`;
    return load(working ? readFileSync(path, 'utf8') : tree.read(path), context, root);
  }
  function load(source: string, context: string, root: boolean) {
    const doc = declarationDocument(source, context, root);
    for (const [path, value] of Object.entries(
      mapping('exempt' in doc ? doc.exempt : {}, `${context} exempt`),
    )) {
      text(path, `${context} exempt path`);
      const reason = text(value, `${context} exempt '${path}' reason`);
      const previous = exemptions.get(path);
      if (previous)
        throw new Error(`${context}: duplicate exempt '${path}' (also in ${previous.context})`);
      exemptions.set(path, { reason, context });
    }
    if ('delivered' in doc) delivered.push(...filePatterns(doc.delivered, `${context} delivered`));
    if ('super-only' in doc)
      superOnly.push(...filePatterns(doc['super-only'], `${context} super-only`));
    if ('unkeyed' in doc) unkeyed.push(...filePatterns(doc.unkeyed, `${context} unkeyed`));
    if (root) {
      if (doc.version !== 1) throw new Error(`${context}: version must be 1`);
      text(doc.project, `${context} project`);
      if ('worker' in doc) workerDeclaration(doc.worker, tree, context);
    }
    for (const [name, value] of Object.entries(
      mapping('inputs' in doc ? doc.inputs : {}, `${context} inputs`),
    )) {
      text(name, `${context} input set name`);
      if (sets.has(name)) throw new Error(`${context}: duplicate input set '${name}'`);
      sets.set(name, patterns(value, `${context} set '${name}'`));
      contexts.set(name, `${context} set '${name}'`);
    }
    for (const [id, value] of Object.entries(
      mapping('tasks' in doc ? doc.tasks : {}, `${context} tasks`),
    )) {
      text(id, `${context} task id`);
      const label = `${context} task '${id}'`;
      if (tasks.has(id)) throw new Error(`${label}: duplicate task '${id}'`);
      const task = mapping(value, label);
      fields(
        task,
        [
          'run',
          'inputs',
          'env',
          'links',
          'needs',
          'sets',
          'platforms',
          'lane',
          'dimensions',
          'keyed',
          'carry',
          'timeout',
          'max-gb',
          'artifacts',
        ],
        label,
      );
      if ('max-gb' in task && (!Number.isInteger(task['max-gb']) || (task['max-gb'] as number) < 1))
        throw new Error(`${label}: max-gb must be a positive whole number`);
      if (
        'timeout' in task &&
        (!Number.isInteger(task.timeout) ||
          (task.timeout as number) < 1 ||
          (task.timeout as number) > 2147483)
      )
        throw new Error(`${label}: timeout must be a whole number of seconds from 1 to 2147483`);
      if ('carry' in task && typeof task.carry !== 'boolean')
        throw new Error(`${label}: carry must be a boolean`);
      if ('dimensions' in task) {
        if (!Array.isArray(task.dimensions)) throw new Error(`${label}: dimensions must be a list`);
        requested.set(
          id,
          [...new Set(task.dimensions.map((name) => text(name, `${label} dimension name`)))].sort(),
        );
      }
      if (
        'platforms' in task &&
        (!Array.isArray(task.platforms) ||
          !task.platforms.length ||
          task.platforms.some((name) => name !== 'darwin' && name !== 'linux') ||
          new Set(task.platforms).size !== task.platforms.length)
      )
        throw new Error(
          `${label}: platforms must be a nonempty list of darwin or linux without repeats`,
        );
      let membership: string[] | undefined;
      if ('sets' in task) {
        if (!Array.isArray(task.sets)) throw new Error(`${label}: sets must be a list`);
        membership = [...new Set(task.sets.map((name) => text(name, `${label} set name`)))];
      }
      let needs: string[] | undefined;
      if ('needs' in task) {
        if (!Array.isArray(task.needs)) throw new Error(`${label}: needs must be a list`);
        needs = [...new Set(task.needs.map((name) => text(name, `${label} provider name`)))];
      }
      let env: string[] | undefined;
      if ('env' in task) {
        if (!Array.isArray(task.env)) throw new Error(`${label}: env must be a list`);
        env = [...new Set(task.env.map((name) => text(name, `${label} env name`)))].sort();
      }
      if (env?.some((name) => name.includes(':')))
        throw new Error(`${label}: env name must not contain ':'`);
      for (const name of [
        'PROOF_LANE_SLOT',
        'PROOF_RUN_PID',
        'PROOF_TASK_ID',
        'PROOF_DECLARATIONS',
      ])
        if (env?.includes(name)) throw new Error(`${label}: ${name} is reserved`);
      const artifacts =
        'artifacts' in task ? filePatterns(task.artifacts, `${label} artifacts`) : undefined;
      for (const pattern of artifacts ?? []) {
        if (isAbsolute(pattern) || pattern.split('/').includes('..'))
          throw new Error(
            `${label} artifacts: expected sandbox-relative glob without '..': '${pattern}'`,
          );
      }
      const links = 'links' in task ? linkList(task.links, label) : undefined;
      tasks.set(id, {
        run: text(task.run, `${label} run`),
        carry: task.carry as boolean | undefined,
        timeout: task.timeout as number | undefined,
        maxGb: task['max-gb'] as number | undefined,
        inputs: patterns(task.inputs, label),
        env,
        artifacts,
        keyed: 'keyed' in task ? filePatterns(task.keyed, `${label} keyed`) : undefined,
        links,
        needs,
        sets: membership,
        platforms: task.platforms as Task['platforms'],
        lane: 'lane' in task ? text(task.lane, `${label} lane`) : undefined,
      });
    }
    return doc;
  }
  const root = read('proof.yaml', true);
  const dimensions = new Map<string, string>();
  for (const [name, command] of Object.entries(
    mapping('dimensions' in root ? root.dimensions : {}, 'proof.yaml dimensions'),
  )) {
    const label = `proof.yaml dimension '${text(name, 'dimension name')}'`;
    if (name.includes(':')) throw new Error(`${label}: name must not contain ':'`);
    dimensions.set(name, text(command, label));
  }
  const lanes = new Map<string, number>();
  for (const [name, limit] of Object.entries(
    mapping('lanes' in root ? root.lanes : {}, 'proof.yaml lanes'),
  )) {
    const label = `proof.yaml lane '${text(name, 'lane name')}'`;
    if (name === 'solo') throw new Error(`${label}: reserved`);
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
      throw new Error(`${label}: expected a positive safe integer`);
    lanes.set(name, limit);
  }
  const providers = new Map<string, Provider>();
  for (const [name, value] of Object.entries(
    mapping('providers' in root ? root.providers : {}, 'proof.yaml providers'),
  )) {
    const label = `proof.yaml provider '${text(name, 'provider name')}'`;
    const provider = mapping(value, label);
    fields(provider, ['start', 'stop', 'lane', 'cores'], label);
    if (
      'cores' in provider &&
      (typeof provider.cores !== 'number' ||
        !Number.isFinite(provider.cores) ||
        provider.cores <= 0)
    )
      throw new Error(`${label} cores: expected a positive finite number`);
    const lane = 'lane' in provider ? text(provider.lane, `${label} lane`) : undefined;
    if (lane !== undefined && !lanes.has(lane)) throw new Error(`${label}: unknown lane '${lane}'`);
    providers.set(name, {
      start: text(provider.start, `${label} start`),
      ...('cores' in provider ? { cores: provider.cores as number } : {}),
      lane,
      ...('stop' in provider ? { stop: text(provider.stop, `${label} stop`) } : {}),
    });
  }
  if ('include' in root) {
    const pattern = text(root.include, 'proof.yaml include');
    const glob = new Bun.Glob(pattern);
    const available = new Set([...tree.files.keys(), ...(working ? dirtyPaths() : [])]);
    const paths = [...available]
      .filter((path) => glob.match(path) && (!working || existsSync(path)))
      .sort();
    if (!paths.length) throw new Error(`ref '${tree.ref}': unmatched include '${pattern}'`);
    for (const path of paths) read(path, false);
  }
  function expand(inputs: Input[], context: string, stack: string[] = []): Input[] {
    return inputs.flatMap((pattern) => {
      if (typeof pattern !== 'string' || !pattern.startsWith('$')) return [pattern];
      const name = pattern.slice(1);
      const set = sets.get(name);
      if (!set) throw new Error(`${context}: unknown input set '${name}'`);
      if (stack.includes(name)) throw new Error(`${context}: cyclic input set '${name}'`);
      return expand(set, context, [...stack, name]);
    });
  }
  let generator: Generator | undefined;
  let generated: [string, string][] = [];
  if ('generate' in root) {
    const label = 'proof.yaml generate';
    const value = mapping(root.generate, label);
    fields(value, ['run', 'inputs', 'links'], label);
    generator = {
      run: text(value.run, `${label} run`),
      inputs: expand(patterns(value.inputs, label), label),
      links: 'links' in value ? linkList(value.links, label) : undefined,
    };
    generated = generate(
      generator,
      tree,
      working ? dirtyPaths() : [],
      text(root.project, 'project'),
    );
    for (const [name, source] of generated) load(source, `${label}: ${name}`, false);
  }
  try {
    for (const [name, set] of sets) expand(set, contexts.get(name) as string, [name]);
    for (const [id, task] of tasks) {
      task.dimensions = requested.get(id)?.map((name) => {
        const command = dimensions.get(name);
        if (command === undefined) throw new Error(`task '${id}': unknown dimension '${name}'`);
        return [name, command];
      });
      if (task.lane !== undefined && task.lane !== 'solo' && !lanes.has(task.lane))
        throw new Error(`task '${id}': unknown lane '${task.lane}'`);
      task.inputs = expand(task.inputs, `ref '${tree.ref}' task '${id}'`);
      const matches = new Map<string, string>();
      for (const input of task.inputs) {
        if (typeof input === 'string' || !('generated' in input)) continue;
        if (!generator) throw new Error(`task '${id}': generated input requires root generate`);
        const glob = new Bun.Glob(input.generated);
        const files = generated.filter(([path]) => glob.match(path));
        if (!files.length)
          throw new Error(`task '${id}': unmatched generated input '${input.generated}'`);
        for (const [path, source] of files) matches.set(path, source);
      }
      if (matches.size) task.generated = generated.filter(([path]) => matches.has(path));
      for (const name of task.needs ?? []) {
        const provider = providers.get(name);
        if (!provider) throw new Error(`task '${id}': unknown provider '${name}'`);
        if (provider.lane !== undefined && provider.lane !== task.lane)
          throw new Error(`task '${id}': provider '${name}' requires lane '${provider.lane}'`);
      }
    }
    const delivery = resolveDelivered(delivered, tree);
    for (const task of tasks.values()) task.delivered = delivery;
    resolveUnkeyed(unkeyed, superOnly, tasks, tree, working);
    const context = `ref '${tree.ref}' proof.yaml`;
    const coverage: string[] = [];
    if ('coverage' in root) {
      if (!Array.isArray(root.coverage)) throw new Error(`${context} coverage: expected a list`);
      coverage.push(
        ...root.coverage.map((pattern) => text(pattern, `${context} coverage pattern`)),
      );
    }
    return {
      project: text(root.project, 'proof.yaml project'),
      tasks,
      generate: generator,
      generated,
      providers,
      dimensions,
      lanes,
      coverage,
      exempt: Object.fromEntries([...exemptions].map(([path, { reason }]) => [path, reason])),
      include: 'include' in root ? text(root.include, 'proof.yaml include') : undefined,
    };
  } catch (error) {
    if (generator) throw new Error(`proof.yaml generate: ${error}`);
    throw error;
  }
}

export function dirtyDeclaration(dirty: string[], include: string | undefined) {
  return dirty.find(
    (path) => path === 'proof.yaml' || (include !== undefined && new Bun.Glob(include).match(path)),
  );
}

export function selectTasks(tasks: Map<string, Task>, set?: string, requested: string[] = []) {
  for (const id of requested) if (!tasks.has(id)) throw new Error(`undeclared task '${id}'`);
  if (set === undefined)
    return requested.length ? new Map([...tasks].filter(([id]) => requested.includes(id))) : tasks;
  const known = [...new Set([...tasks.values()].flatMap((task) => task.sets ?? []))].sort();
  if (!known.includes(set))
    throw new Error(`unknown task set '${set}'; known sets: ${known.join(', ') || 'none'}`);
  return new Map([...tasks].filter(([, task]) => task.sets?.includes(set)));
}
