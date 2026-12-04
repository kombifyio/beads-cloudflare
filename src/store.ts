// This deployment's one store object: the team named by the TEAM binding. A Worker that embeds the
// engine (src/engine.ts) addresses its own objects instead and never reads this.
import type { TeamStore } from "./tracker/team-store";
import type { TrackerHost } from "./http/endpoint";

export function storeFor(env: Env): DurableObjectStub<TeamStore> {
  const ns = env.TEAM_STORE as unknown as DurableObjectNamespace<TeamStore>;
  return ns.get(ns.idFromName(env.TEAM));
}

/** The tracker host of this deployment: its team's object and the merge-permit signing key. */
export function operatorHost(env: Env): TrackerHost {
  return { store: storeFor(env), mergePermitKey: env.COOKIE_ENCRYPTION_KEY };
}
