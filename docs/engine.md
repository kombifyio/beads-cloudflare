# Embedding the store engine

A deployed store is one Worker with one Durable Object per team. A Worker that runs its own product can embed
the same engine instead: it binds the store class under its own namespace, keeps one object per name it owns (a
project, a customer, a workspace) and authenticates every caller itself. Each object then serves the tracker HTTP
contract ([profile](profile.md)) and the MCP tools of a deployed store, with the same claims, leases, idempotency
receipts and event journal.

The engine serves only those two surfaces. It issues no keys and serves no sign-in, admin, dashboard, portfolio,
backup or merge-permit route; the host owns authentication, backups and deletion of its objects.

## Host requirements

- The `nodejs_compat` compatibility flag (the MCP handler and some operations use Node built-ins).
- A bundler that compiles TypeScript from `node_modules`, such as Wrangler or esbuild: the `./engine` export is the
  TypeScript source. A host that type-checks it also needs the Workers runtime types and `@types/node`.
- The packages the engine imports: `@cloudflare/workers-oauth-provider`, `@modelcontextprotocol/server` and `zod`, in
  the ranges listed under `peerDependencies` in `package.json` (the exact versions under `devDependencies` are the
  tested ones). They are optional peers so the setup tool installs without them; a host must add them to its own
  dependencies, or its bundle fails to resolve them.
- A Durable Object binding for the class `TeamStore` with a SQLite migration (`new_sqlite_classes`), re-exported
  from the host's main module.

```jsonc
// wrangler.jsonc of the host
"compatibility_flags": ["nodejs_compat"],
"durable_objects": { "bindings": [{ "name": "PROJECT_BACKLOG", "class_name": "TeamStore" }] },
"migrations": [{ "tag": "backlog-v1", "new_sqlite_classes": ["TeamStore"] }]
```

## Serving a request

```ts
import { handleMcpRequest, handleTrackerRequest, storeIn, TeamStore } from "beads-cloudflare/engine";

export { TeamStore };

export default {
  async fetch(request, env) {
    const caller = await verifyCaller(request, env); // the host's own authentication
    const host = {
      store: storeIn(env.PROJECT_BACKLOG, caller.projectId, { jurisdiction: caller.jurisdiction }),
      principal: { subject: caller.subject, name: caller.name, write: caller.canWrite, trackers: ["backlog"] },
    };
    const path = new URL(request.url).pathname;
    if (path === "/mcp") return handleMcpRequest(request, host);
    if (path.startsWith("/t/")) return handleTrackerRequest(request, host);
    return new Response("Not found", { status: 404 });
  },
};
```

`storeIn(namespace, name, { jurisdiction })` returns the object for one name; the same name always reaches the same
object and its data. A jurisdiction keeps that object's data in the named region and must stay the same for the
name. Tracker requests use the `/t/{tracker}/v0/...` paths of the [profile](profile.md) and MCP requests the path
`/mcp`; a host that mounts them under another prefix rewrites the URL before it calls the engine. The MCP handler
checks the `Host` header only for `localhost` and `*.workers.dev` hostnames; a host serving browsers on its own domain
applies its own origin checks.

## The caller

The engine trusts the principal the host passes and checks nothing else about the caller:

| Field | Meaning |
| --- | --- |
| `subject` | Stable verified identity, unique across the host. It holds claims and is recorded as the verified principal of every write. |
| `name` | Display name. |
| `email` | Recorded as the author of writes and comments; defaults to `subject`. |
| `write` | `true` admits reads and writes (`beads:read`, `beads:write`); `false` reads only. The import scope is never granted. |
| `trackers` | The trackers of the addressed object the caller may use. Required and non-empty: there is no "every tracker" grant. |
| `expiresAt` | Optional expiry of the host's credential, in seconds since the Unix epoch; shown by the context read. The engine does not enforce it: the host refuses an expired caller. |

A malformed principal or store name throws a `TypeError` before any store access, so a host bug fails closed. The
context read reports the caller with `kind: "host"`.

## What the host owns

- Authentication and authorization of every caller, and the choice of which object a caller may address.
- Backups, export and deletion of its objects: the scheduled backup of a deployed store covers only that
  deployment's team object.
  - **Deletion and erasure:** `purgeStore(store)` erases everything one object holds (every tracker, issue, comment,
    event, memory and receipt) in one atomic step (`deleteAll()` on SQLite storage) and throws unless the readback
    afterwards finds it empty. The object keeps working for the host and starts a fresh history on its next write.
    No request route reaches it.
  - **Backup and restore:** SQLite-backed Durable Objects keep a point-in-time-recovery log for 30 days
    (`ctx.storage.getBookmarkForTime`, `onNextSessionRestoreBookmark`). It is not available in local development, so a
    host proves a restore on its deployed Worker. A restore to a time before a purge brings erased data back, so the
    host's erasure policy counts these 30 days as backup retention.
- Limits per object: one object's storage and throughput are Cloudflare's per-object limits
  ([costs and limits](costs-and-limits.md)).
