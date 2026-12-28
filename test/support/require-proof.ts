// Loaded before every `bun test` in this checkout (bunfig.toml). A bare test run publishes no
// proof, so the next gate reruns it: this repository exists to end that, and uses itself.
if (!process.env.PROOF_TASK_ID) {
  console.error(
    [
      'refused: tests in this repository run only as proof tasks, never as a bare `bun test`.',
      '  one slow file:  bun --no-env-file src/cli.ts run --tasks slow:<file name without .slow.test.ts>',
      '  the fast tests: bun --no-env-file src/cli.ts run --tasks test-fast',
      '  everything a push needs: bun --no-env-file src/cli.ts run --set push',
    ].join('\n'),
  );
  process.exit(2);
}
