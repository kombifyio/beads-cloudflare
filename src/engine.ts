// The store engine for a Worker that embeds it (package entry `beads-cloudflare/engine`, docs/engine.md).
//
// The host binds `TeamStore` under its own Durable Object namespace, chooses one object per name it owns
// (a project, a customer, a workspace) and authenticates every caller itself. The engine then runs the same
// tracker HTTP contract and MCP tools as a deployed store, with the same claims, leases, idempotency and
// event journal. It never reads a binding, issues no keys and serves no sign-in, admin, dashboard,
// portfolio, backup or merge-permit route: those belong to the deployment that embeds it.
import { handleTracker } from "./http/endpoint";
import { handleMcp } from "./mcp/endpoint";
import type { RequestAuth } from "./auth/request";
import { SCOPE_READ, SCOPE_WRITE, type Principal } from "./auth/scopes";
import type { TeamStore } from "./tracker/team-store";
import { hasControlChar, isTrackerId, MAX_TRACKER } from "./tracker/util";

export { TeamStore } from "./tracker/team-store";

const MAX_NAME = 200;
const MAX_TRACKERS = 100;

/** A caller the host has already verified. The engine trusts these fields and checks nothing else about the caller. */
export interface HostPrincipal {
  /** Stable verified subject, unique across the host (for example `sites:user:<id>`). Holds claims and is recorded on every write. */
  subject: string;
  /** Display name. */
  name: string;
  /** Recorded as the author of writes and comments; defaults to `subject`. */
  email?: string;
  /** Whether the caller may write; `false` admits reads only. */
  write: boolean;
  /** The trackers of the addressed store this caller may use. Required and non-empty: an embedded engine grants no "every tracker". */
  trackers: readonly string[];
  /** When the host's credential for this caller expires, in seconds since the Unix epoch; shown by the context read. */
  expiresAt?: number;
}

export interface HostRequest {
  /** The store object this request addresses, usually from {@link storeIn}. */
  store: DurableObjectStub<TeamStore>;
  principal: HostPrincipal;
}

export interface StoreOptions {
  /** Keep the object's data in this jurisdiction (Durable Object jurisdictions, for example `eu`). */
  jurisdiction?: DurableObjectJurisdiction;
}

/** The store object for one name the host owns. The same name always reaches the same object and its data. */
export function storeIn(namespace: DurableObjectNamespace<TeamStore>, name: string, options: StoreOptions = {}): DurableObjectStub<TeamStore> {
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME || hasControlChar(name)) {
    throw new TypeError(`store name must be 1 to ${MAX_NAME} characters without control characters`);
  }
  const ns = options.jurisdiction ? namespace.jurisdiction(options.jurisdiction) : namespace;
  return ns.get(ns.idFromName(name));
}

function boundedText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_NAME || hasControlChar(value)) {
    throw new TypeError(`principal.${field} must be 1 to ${MAX_NAME} characters without control characters`);
  }
  return value;
}

/** A host programming error fails closed before any store access: the request is never served. */
function authFor(request: Request, principal: HostPrincipal): RequestAuth {
  const sub = boundedText(principal.subject, "subject");
  const name = boundedText(principal.name, "name");
  const email = principal.email === undefined ? sub : boundedText(principal.email, "email");
  if (typeof principal.write !== "boolean") throw new TypeError("principal.write must be a boolean");
  const trackers = principal.trackers;
  if (!Array.isArray(trackers) || trackers.length === 0 || trackers.length > MAX_TRACKERS || !trackers.every(isTrackerId)) {
    throw new TypeError(`principal.trackers must list 1 to ${MAX_TRACKERS} tracker ids (lowercase letters, digits and single hyphens, at most ${MAX_TRACKER} characters)`);
  }
  if (principal.expiresAt !== undefined && !Number.isSafeInteger(principal.expiresAt)) throw new TypeError("principal.expiresAt must be whole seconds");
  const scope = principal.write ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ];
  const props: Principal = { sub, email, name, kind: "host", scopes: scope, trackers: [...new Set(trackers)] };
  return { props, auth: { token: "", audience: new URL(request.url).origin, scope, expiresAt: principal.expiresAt, userId: sub, clientId: sub } };
}

/** One request of the tracker HTTP contract (`/t/{tracker}/v0/...`, docs/profile.md) against the addressed store. */
export function handleTrackerRequest(request: Request, host: HostRequest): Promise<Response> {
  return handleTracker(request, { store: host.store }, authFor(request, host.principal));
}

/**
 * Erases everything the addressed store holds (every tracker, issue, comment, event, memory and receipt) in one
 * atomic step, for the host's deletion and data-subject erasure. Throws unless the readback after the erase finds
 * the store empty. Only the host's own code reaches it; no request route does.
 */
export async function purgeStore(store: DurableObjectStub<TeamStore>): Promise<void> {
  const left = await store.purge();
  if (left.issues !== 0 || left.events !== 0 || left.comments !== 0 || left.memories !== 0) {
    throw new Error(`store not empty after purge: ${JSON.stringify(left)}`);
  }
}

/** One MCP request (Streamable HTTP, stateless) with the store's tracker tools bound to the addressed store and caller. */
export function handleMcpRequest(request: Request, host: HostRequest): Promise<Response> {
  return handleMcp(request, { store: host.store }, authFor(request, host.principal));
}
