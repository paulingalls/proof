export function positive(value: unknown, label: string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new Error(`${label}: expected a positive finite number`);
  return value;
}

export function taskOptions(task: Record<string, unknown>, label: string) {
  if ('max-gb' in task && (!Number.isInteger(task['max-gb']) || (task['max-gb'] as number) < 1))
    throw new Error(`${label}: max-gb must be a positive whole number`);
  if (
    'timeout' in task &&
    (!Number.isInteger(task.timeout) ||
      (task.timeout as number) < 1 ||
      (task.timeout as number) > 2147483)
  )
    throw new Error(`${label}: timeout must be a whole number of seconds from 1 to 2147483`);
  if ('container-gb' in task) positive(task['container-gb'], `${label}: container-gb`);
  if ('logs' in task && task.logs !== 'local') throw new Error(`${label}: logs must be local`);
  if ('carry' in task && typeof task.carry !== 'boolean')
    throw new Error(`${label}: carry must be a boolean`);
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
}
