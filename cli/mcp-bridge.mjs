// `beads-cloudflare mcp`: a stdio MCP server that forwards every message to the store's Streamable HTTP endpoint (/mcp)
// with the credential bd uses on this machine. An agent's MCP configuration then needs no key in an environment
// variable. Standard output carries only JSON-RPC messages; diagnostics go to standard error.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

/** Writes one JSON-RPC message per line. */
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** The JSON-RPC messages in a text/event-stream body. */
function eventMessages(text) {
  const out = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) continue;
    try {
      out.push(JSON.parse(data));
    } catch (error) {
      process.stderr.write(`beads-cloudflare mcp: dropped malformed SSE event (${error instanceof Error ? error.message : String(error)})\n`);
    }
  }
  return out;
}

const TRANSIENT_STATUS = new Set([408, 429, 502, 503, 504]);
// Fail-closed allowlists:
// - READ_ONLY_TOOLS may always be retried on transient failures without mutation_id.
// - IDEMPOTENT_WRITE_TOOLS are known server write tools whose handlers consume mutation_id;
//   the bridge auto-injects a per-request mutation_id ONLY for these so unknown/host-extension
//   write tools are never silently auto-keyed or retried after an uncertain dispatch.
const READ_ONLY_TOOLS = new Set([
  "tracker_context", "bead_operation_list", "bead_operation_inspect",
  "bead_changes", "bead_analysis", "bead_get", "bead_list", "bead_ready", "bead_history",
  "memory_get", "memory_list",
  "beads_ready", "beads_show", "beads_list", "beads_search", "beads_actionable_work",
]);
const IDEMPOTENT_WRITE_TOOLS = new Set([
  "beads_create", "beads_update", "beads_comment", "beads_close", "beads_block",
  "bead_operation_create", "bead_operation_advance",
  "bead_create", "bead_update", "bead_close", "bead_reopen",
  "bead_claim", "bead_claim_next", "bead_release",
  "bead_comment_add", "bead_dependency_add", "bead_dependency_remove",
  "memory_put", "memory_forget",
]);

function isWriteCall(item) {
  if (!item || item.method !== "tools/call") return false;
  const name = item.params?.name;
  return !(typeof name === "string" && READ_ONLY_TOOLS.has(name));
}

function isKnownIdempotentWrite(item) {
  if (!item || item.method !== "tools/call") return false;
  const name = item.params?.name;
  return typeof name === "string" && IDEMPOTENT_WRITE_TOOLS.has(name);
}

/** Auto-inject a stable per-request UUID mutation_id ONLY on known write tools that honor it. */
function withAutoMutationIds(message) {
  const patch = (item) => {
    if (!isKnownIdempotentWrite(item)) return item;
    const args = item.params?.arguments;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      if (typeof args.mutation_id === "string" && args.mutation_id.trim().length > 0) return item;
      return { ...item, params: { ...item.params, arguments: { ...args, mutation_id: `bridge-${randomUUID()}` } } };
    }
    return item;
  };
  return Array.isArray(message) ? message.map(patch) : patch(message);
}

/** Only read/protocol messages or known server write tools with a non-empty mutation_id may be retried. */
function isSafeToRetry(message) {
  const list = Array.isArray(message) ? message : [message];
  return list.every((item) => {
    if (!isWriteCall(item)) return true;
    if (!isKnownIdempotentWrite(item)) return false;
    const mutationId = item.params?.arguments?.mutation_id;
    return typeof mutationId === "string" && mutationId.trim().length > 0;
  });
}

function inspectTrackers(message) {
  const list = Array.isArray(message) ? message : [message];
  const trackers = new Set();
  let multiTrackerRead = false;
  for (const item of list) {
    const t = item?.params?.arguments?.tracker;
    if (typeof t === "string" && t.trim()) trackers.add(t.trim());
    if (item?.method === "tools/call" && item?.params?.name === "beads_actionable_work") {
      multiTrackerRead = true;
    }
  }
  if (trackers.size > 1 || (multiTrackerRead && trackers.size > 0)) {
    return { mixed: true, tracker: undefined, multiTrackerRead: false };
  }
  return { mixed: false, tracker: trackers.size === 1 ? [...trackers][0] : undefined, multiTrackerRead };
}

function explicitMutationIds(message) {
  const list = Array.isArray(message) ? message : [message];
  const ids = [];
  for (const item of list) {
    if (!isKnownIdempotentWrite(item)) continue;
    const mid = item?.params?.arguments?.mutation_id;
    if (typeof mid === "string" && mid.trim()) ids.push(mid.trim());
  }
  return ids;
}

function errorData(item) {
  if (!isWriteCall(item)) return undefined;
  const mutationId = item?.params?.arguments?.mutation_id;
  return {
    x_outcome: "unknown",
    x_mutation_applied: null,
    ...(typeof mutationId === "string" && mutationId.trim() ? { mutation_id: mutationId.trim() } : {}),
  };
}

function normalizeResolvedCredential(value, fallbackPrincipal = null) {
  if (typeof value === "string") return { token: value, principalKey: fallbackPrincipal, subject: null };
  if (value && typeof value === "object" && typeof value.token === "string") {
    return {
      token: value.token,
      principalKey: typeof value.principalKey === "string" ? value.principalKey : fallbackPrincipal,
      subject: typeof value.subject === "string" && value.subject ? value.subject : null,
    };
  }
  throw new Error("credential resolver returned no bearer token");
}

function replyIndicatesUncertain(reply) {
  if (!reply || typeof reply !== "object") return true;
  if (reply.error?.data?.x_outcome === "unknown") return true;
  const sc = reply.result?.structuredContent;
  if (sc && typeof sc === "object" && (sc.x_outcome === "unknown" || sc.code === "write_outcome_unknown")) return true;
  return false;
}

export async function runBridge({ endpoint, key, initialPrincipalKey = null, defaultTracker = "", resolveKey, fetchImpl = fetch }) {
  const sessions = new Map();
  let protocol;
  const activeKeys = new Map();
  const refreshInFlight = new Map();
  const subjectByToken = new Map();
  // Pin the principal identity (verified Worker subject + principalKey + bearer) AND unresolved
  // uncertainty state for each mutation_id across caller retries within this bridge process.
  // Unresolved (uncertain: true) bindings are never evicted so a later retry never loses
  // its x_outcome=unknown history or switches principals/accounts.
  const mutationBindings = new Map();
  if (key) activeKeys.set(defaultTracker || "", { token: key, principalKey: initialPrincipalKey, subject: null });
  const pending = new Set();

  function rememberSubject(token, subject) {
    if (!token || typeof subject !== "string" || !subject) return;
    subjectByToken.set(token, subject);
    if (subjectByToken.size > 512) {
      const oldest = subjectByToken.keys().next().value;
      if (oldest !== undefined) subjectByToken.delete(oldest);
    }
  }

  async function verifyTokenSubject(token, tracker) {
    if (subjectByToken.has(token)) return subjectByToken.get(token);
    if (!tracker) return null;
    try {
      const probe = await fetchImpl(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `sub-probe-${randomUUID()}`, method: "tools/call", params: { name: "tracker_context", arguments: { tracker } } }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!probe.ok) {
        await probe.body?.cancel().catch(() => {});
        return null;
      }
      const text = await probe.text();
      const type = probe.headers.get("content-type") ?? "";
      const list = type.includes("text/event-stream") ? eventMessages(text) : [JSON.parse(text)].flat();
      const sub = list.find((m) => typeof m?.result?.structuredContent?.x_identity?.subject === "string")?.result?.structuredContent?.x_identity?.subject ?? null;
      if (sub) rememberSubject(token, sub);
      return sub;
    } catch {
      return null;
    }
  }

  function rememberMutationBindings(ids, { principalKey, subject, bearer, uncertain }) {
    for (const id of ids) {
      const prev = mutationBindings.get(id);
      mutationBindings.set(id, {
        principalKey: principalKey ?? prev?.principalKey ?? null,
        subject: subject ?? prev?.subject ?? null,
        bearer: bearer ?? prev?.bearer ?? null,
        uncertain: uncertain !== undefined ? uncertain : (prev?.uncertain ?? false),
      });
    }
    if (mutationBindings.size > 4096) {
      for (const [id, entry] of mutationBindings) {
        if (mutationBindings.size <= 4096) break;
        if (!entry.uncertain) mutationBindings.delete(id);
      }
    }
  }

  async function currentKey(slot = "", { forceRefresh = false, failedKey = null, tracker = undefined, preferMultiTracker = false, requiredPrincipalKey = null, expectedSubject = null } = {}) {
    if (!resolveKey) {
      const fallback = activeKeys.get(defaultTracker || "") ?? activeKeys.get("") ?? (key ? { token: key, principalKey: initialPrincipalKey, subject: null } : null);
      if (!fallback) throw new Error("no credential configured");
      if (requiredPrincipalKey && fallback.principalKey && fallback.principalKey !== requiredPrincipalKey) {
        throw new Error(`credential principal mismatch for replay (${fallback.principalKey} !== ${requiredPrincipalKey})`);
      }
      return fallback;
    }
    const flightKey = requiredPrincipalKey ? `${slot}#${requiredPrincipalKey}#${expectedSubject ?? ""}` : slot;
    if (refreshInFlight.has(flightKey)) return refreshInFlight.get(flightKey);
    const held = activeKeys.get(slot);
    const heldMatchesPrincipal = !requiredPrincipalKey || (held?.principalKey && held.principalKey === requiredPrincipalKey);
    const heldMatchesSubject = !expectedSubject || (held?.subject ?? subjectByToken.get(held?.token)) === expectedSubject;
    if (forceRefresh && failedKey && held && heldMatchesPrincipal && heldMatchesSubject && held.token !== failedKey) return held;
    if (!forceRefresh && held && heldMatchesPrincipal && heldMatchesSubject) return held;
    const promise = Promise.resolve(resolveKey({ forceRefresh, failedKey, tracker, preferMultiTracker, requiredPrincipalKey }))
      .then(async (raw) => {
        const next = normalizeResolvedCredential(raw, null);
        if (next.subject) rememberSubject(next.token, next.subject);
        if (requiredPrincipalKey && next.principalKey !== requiredPrincipalKey) {
          throw new Error(`credential refresh switched principal (${next.principalKey ?? "unknown"} !== ${requiredPrincipalKey})`);
        }
        if (expectedSubject && next.token !== failedKey) {
          const verifiedSub = next.subject ?? await verifyTokenSubject(next.token, tracker ?? defaultTracker);
          if (!verifiedSub || verifiedSub !== expectedSubject) {
            throw new Error(`refreshed credential subject could not be proven identical (${verifiedSub ?? "unknown"} !== ${expectedSubject})`);
          }
          next.subject = verifiedSub;
        }
        if (!requiredPrincipalKey || !held || held.principalKey === next.principalKey) {
          activeKeys.set(slot, next);
        }
        return next;
      })
      .finally(() => { refreshInFlight.delete(flightKey); });
    refreshInFlight.set(flightKey, promise);
    return promise;
  }

  async function forward(rawMessage) {
    const callerMutationIds = explicitMutationIds(rawMessage);
    const message = withAutoMutationIds(rawMessage);
    const requests = (Array.isArray(message) ? message : [message]).filter((m) => m && m.id !== undefined && m.method);
    const reqById = new Map(requests.map((m) => [m.id, m]));
    const retryable = isSafeToRetry(message);
    const routing = inspectTrackers(message);
    let refreshedAuth = false;
    let lastReason = "the store did not answer";

    const existingBindings = callerMutationIds.map((id) => mutationBindings.get(id)).filter(Boolean);
    let uncertainDispatch = existingBindings.some((b) => b.uncertain);

    const failUnanswered = (answered, text, { unknownOutcome = true } = {}) => {
      for (const [id, req] of reqById) {
        if (answered.has(id)) continue;
        const data = (unknownOutcome || uncertainDispatch) ? errorData(req) : undefined;
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: text, ...(data ? { data } : {}) } });
      }
    };

    if (routing.mixed) {
      failUnanswered(new Set(), "mixed trackers in one JSON-RPC batch are not supported; send one tracker per request", { unknownOutcome: false });
      return;
    }

    const slot = routing.multiTrackerRead ? "__portfolio__" : (routing.tracker ?? (defaultTracker || ""));
    // Pin the principal identity across retries of the same mutation_id. A replay must use the
    // exact same bearer, OR a renewed token whose verified Worker subject (x_identity.subject)
    // is proven identical to the original dispatch's subject.
    const pinnedIdentities = [...new Set(existingBindings.map((b) => b.subject ? `sub:${b.subject}` : (b.principalKey ?? `raw:${b.bearer}`)))];
    if (pinnedIdentities.length > 1) {
      failUnanswered(new Set(), "batch mixes mutation_ids bound to different credentials; replay each separately", { unknownOutcome: false });
      return;
    }
    const priorBinding = existingBindings[0] ?? null;
    const requiredPrincipalKey = priorBinding?.principalKey ?? null;
    const priorSubject = priorBinding?.subject ?? (priorBinding?.bearer ? subjectByToken.get(priorBinding.bearer) ?? null : null);

    let credential;
    try {
      credential = priorBinding
        ? { token: priorBinding.bearer, principalKey: priorBinding.principalKey, subject: priorSubject }
        : await currentKey(slot, { forceRefresh: false, tracker: routing.tracker, preferMultiTracker: routing.multiTrackerRead, requiredPrincipalKey });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`beads-cloudflare mcp: credential resolution failed (${reason})\n`);
      failUnanswered(new Set(), `credential unavailable (${reason})`, { unknownOutcome: uncertainDispatch });
      return;
    }
    let bearer = credential.token;
    let principalKey = credential.principalKey;
    let subject = credential.subject ?? subjectByToken.get(bearer) ?? null;
    const allMutationIds = explicitMutationIds(message);
    rememberMutationBindings(allMutationIds, { principalKey, subject, bearer });

    const markAllUncertain = () => {
      uncertainDispatch = true;
      rememberMutationBindings(allMutationIds, { principalKey, subject, bearer, uncertain: true });
    };

    for (let attempt = 0; attempt < 3; attempt++) {
      const headers = { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
      const slotSession = sessions.get(slot);
      if (slotSession) headers["Mcp-Session-Id"] = slotSession;
      if (protocol) headers["Mcp-Protocol-Version"] = protocol;
      try {
        const response = await fetchImpl(endpoint, { method: "POST", headers, body: JSON.stringify(message), redirect: "error", signal: AbortSignal.timeout(120000) });
        const nextSession = response.headers.get("mcp-session-id");
        if (nextSession) sessions.set(slot, nextSession);
        // On a fresh call (!uncertainDispatch && !priorBinding), 401 refreshes freely.
        // After an uncertain dispatch or on a replay, switching bearers is ONLY permitted
        // when the original authenticated subject is known AND the refreshed token proves
        // the exact same Worker subject (preventing cross-account duplication within the
        // same OAuth origin or GitHub repository slot).
        const canAttempt401Refresh = Boolean(resolveKey && !refreshedAuth && ((!uncertainDispatch && !priorBinding) || subject));
        if (response.status === 401 && canAttempt401Refresh) {
          refreshedAuth = true;
          await response.body?.cancel().catch(() => {});
          try {
            const refreshed = await currentKey(slot, {
              forceRefresh: true,
              failedKey: bearer,
              tracker: routing.tracker,
              preferMultiTracker: routing.multiTrackerRead,
              requiredPrincipalKey: (uncertainDispatch || priorBinding) ? principalKey : requiredPrincipalKey,
              expectedSubject: (uncertainDispatch || priorBinding) ? subject : null,
            });
            // Never carry the previous bearer's verified subject onto a different replacement token.
            subject = refreshed.token === bearer
              ? (refreshed.subject ?? subjectByToken.get(refreshed.token) ?? subject)
              : (refreshed.subject ?? subjectByToken.get(refreshed.token) ?? null);
            bearer = refreshed.token;
            principalKey = refreshed.principalKey;
            rememberMutationBindings(allMutationIds, { principalKey, subject, bearer });
            sessions.delete(slot);
            attempt--;
            continue;
          } catch (refreshError) {
            process.stderr.write(`beads-cloudflare mcp: 401 credential refresh failed (${refreshError instanceof Error ? refreshError.message : String(refreshError)})\n`);
            failUnanswered(new Set(), `the store refused the request (HTTP 401; refresh failed)`, { unknownOutcome: uncertainDispatch });
            return;
          }
        }
        if (response.status === 202 || response.status === 204) {
          if (reqById.size > 0) {
            markAllUncertain();
            failUnanswered(new Set(), `the store returned HTTP ${response.status} without a JSON-RPC reply`, { unknownOutcome: true });
          }
          return;
        }
        const text = await response.text();
        if (!response.ok) {
          if (response.status >= 500 || response.status === 408) markAllUncertain();
          const mayHaveApplied = response.status >= 500 || response.status === 408 || uncertainDispatch;
          if (retryable && TRANSIENT_STATUS.has(response.status) && attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
            continue;
          }
          let detail = `HTTP ${response.status}`;
          try {
            const body = JSON.parse(text);
            if (body && typeof body === "object" && body.jsonrpc) {
              if (body.id !== undefined && body.id !== null && reqById.has(body.id)) {
                const req = reqById.get(body.id);
                const extra = mayHaveApplied ? errorData(req) : undefined;
                const reply = extra && body.error && typeof body.error === "object"
                  ? { ...body, error: { ...body.error, data: { ...(body.error.data && typeof body.error.data === "object" ? body.error.data : {}), ...extra } } }
                  : body;
                send(reply);
                failUnanswered(new Set([body.id]), `the store refused the request (${detail})`, { unknownOutcome: mayHaveApplied });
                return;
              }
              if (reqById.size === 0) {
                send(body);
                return;
              }
              detail += `: ${body.error?.message ?? ""}`.replace(/: $/, "");
            } else if (body && typeof body === "object") {
              detail += `: ${body.error_description ?? body.detail ?? body.error ?? ""}`.replace(/: $/, "");
            }
          } catch {}
          if (reqById.size === 0) process.stderr.write(`beads-cloudflare mcp: notification refused (${detail})\n`);
          failUnanswered(new Set(), `the store refused the request (${detail})`, { unknownOutcome: mayHaveApplied });
          return;
        }
        const type = response.headers.get("content-type") ?? "";
        let messages;
        try {
          if (type.includes("text/event-stream")) {
            messages = eventMessages(text);
          } else {
            const parsed = JSON.parse(text);
            messages = (Array.isArray(parsed) ? parsed : [parsed]).filter((item) => item && typeof item === "object");
          }
        } catch (parseError) {
          markAllUncertain();
          const reason = parseError instanceof Error ? parseError.message : String(parseError);
          process.stderr.write(`beads-cloudflare mcp: malformed HTTP 200 JSON-RPC reply (${reason})\n`);
          failUnanswered(new Set(), `the store returned an unreadable JSON-RPC reply (${reason})`, { unknownOutcome: true });
          return;
        }
        const answered = new Set();
        for (const reply of messages) {
          if (reply?.result?.protocolVersion && typeof reply.result.protocolVersion === "string") protocol = reply.result.protocolVersion;
          const observedSub = reply?.result?.structuredContent?.x_identity?.subject;
          if (typeof observedSub === "string" && observedSub) {
            rememberSubject(bearer, observedSub);
            subject = observedSub;
          }
          if (reply && reply.id !== undefined) {
            answered.add(reply.id);
            const req = reqById.get(reply.id);
            const mid = req?.params?.arguments?.mutation_id;
            if (typeof mid === "string" && mid.trim()) {
              const stillUncertain = replyIndicatesUncertain(reply);
              rememberMutationBindings([mid.trim()], { principalKey, subject, bearer, uncertain: stillUncertain });
            }
          }
          send(reply);
        }
        if (answered.size < reqById.size) {
          markAllUncertain();
          failUnanswered(answered, "the store response ended without a JSON-RPC reply for this request", { unknownOutcome: true });
        }
        return;
      } catch (error) {
        markAllUncertain();
        lastReason = error?.cause?.code ?? error?.message ?? String(error);
        if (retryable && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
          continue;
        }
        if (reqById.size === 0) process.stderr.write(`beads-cloudflare mcp: notification transport failed (${lastReason})\n`);
        failUnanswered(new Set(), `the store did not answer (${lastReason})`, { unknownOutcome: true });
        return;
      }
    }
    markAllUncertain();
    failUnanswered(new Set(), `the store did not answer (${lastReason})`, { unknownOutcome: true });
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    const task = forward(message).finally(() => pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
  for (const [slot, slotSession] of sessions) {
    const cleanupKey = activeKeys.get(slot)?.token;
    if (!cleanupKey) continue;
    await fetchImpl(endpoint, { method: "DELETE", headers: { Authorization: `Bearer ${cleanupKey}`, "Mcp-Session-Id": slotSession }, redirect: "error", signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
  return 0;
}
