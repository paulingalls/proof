import { redacted, storeConfig } from './config';
import { declarations } from './declarations';
import { dimension } from './dimensions';
import { RefTree } from './git';
import { Jobs, type Worker } from './jobs';
import { postgres, UnreachableStore } from './postgres';
import { sqlite, sqlitePath } from './sqlite';
import { initialize } from './store-schema';

export async function doctor() {
  const { project, dimensions } = declarations(new RefTree('HEAD'), true);
  const diagnostic = await diagnose(project);
  console.log(`Store: ${diagnostic.store}`);
  console.log(
    `Reachability: ${diagnostic.reason ? `unreachable (${diagnostic.reason})` : 'reachable'}`,
  );
  console.log(`Schema version: ${diagnostic.version ?? 'unavailable'}`);
  console.log(`Replica: ${diagnostic.replica}`);
  console.log(`Project: ${project}`);
  console.log(`Bun: ${Bun.version}`);
  for (const worker of diagnostic.workers)
    console.log(
      `Worker: ${worker.host}; project ${worker.project}; ${worker.platform}; ${worker.kind} jobs; capacity ${worker.capacity} cores; claimed ${worker.claimed.toFixed(1)} cores; proof ${worker.proof_version}; ${worker.live ? 'live' : 'lost'}; last seen ${worker.seen_at}${worker.no_room === null ? '' : `; no room: ${worker.no_room}`}`,
    );
  let failed = Boolean(diagnostic.reason);
  for (const [name, command] of dimensions) {
    const resolved = dimension(name, command);
    console.log(`Dimension ${name}: ${resolved.value ?? `unavailable (${resolved.reason})`}`);
    failed ||= resolved.reason !== undefined;
  }
  return failed ? 1 : 0;
}

async function diagnose(project: string) {
  const { url, excluded } = storeConfig(project);
  const backend = url ? postgres(url) : sqlite();
  let version: number | undefined;
  let reason: string | undefined;
  let workers: Worker[] = [];
  try {
    version = await initialize(backend);
    if (backend.remote) workers = await new Jobs(backend).workers(project);
  } catch (error) {
    if (error instanceof UnreachableStore) reason = error.message;
    else {
      try {
        await backend.close();
      } catch {
        /* Preserve the diagnostic failure. */
      }
      throw error;
    }
  }
  try {
    await backend.close();
  } catch (error) {
    if (!(reason && error instanceof UnreachableStore)) throw error;
  }
  return {
    store: excluded ?? (url ? redacted(url) : sqlitePath()),
    replica: sqlitePath(),
    version,
    reason,
    workers,
  };
}
