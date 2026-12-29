/** Each flag once; a value flag's value is present and does not start with `-`. */
export function flags<V extends string, S extends string>(
  args: string[],
  usage: string,
  valueFlags: readonly V[],
  switches: readonly S[],
) {
  const values: Partial<Record<V, string>> = {};
  const on = new Set<S>();
  for (let i = 0; i < args.length; i++) {
    const toggled = switches.find((name) => name === args[i]);
    const named = valueFlags.find((name) => name === args[i]);
    const value = args[i + 1];
    if (toggled && !on.has(toggled)) on.add(toggled);
    else if (named && values[named] === undefined && value && !value.startsWith('-'))
      values[named] = args[++i];
    else throw new Error(usage);
  }
  return { values, on };
}
