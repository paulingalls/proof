export function providerProcessEnv(pid: number, slot?: number) {
  const env = { ...process.env };
  env.PROOF_RUN_PID = String(pid);
  delete env.PROOF_LANE_SLOT;
  delete env.PROOF_PROVIDER_ENV;
  if (slot !== undefined) env.PROOF_LANE_SLOT = String(slot);
  return env;
}
