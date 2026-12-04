// Unified OAuth credential custody and per-grant rotating refresh for the OSS CLI.
// Credentials live under credentials.json -> [origin].oauth = { client_id, access_token,
// refresh_token, expires_at, scope }, preserving any static agent keys or GitHub bindings.
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { exchangeOrigin, readGithubCredentials, updateCredentialFile } from "./github-auth.mjs";
import { registerSecret } from "./output.mjs";

const TOKEN_RE = /^[!-~]+$/;

function normalizeKey(value) {
  return String(value ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

/** Parses an ISO-8601 timestamp or legacy millisecond epoch into epoch ms (NaN when invalid). */
export function parseOauthExpiry(expiresAt) {
  if (typeof expiresAt === "number") return Number.isFinite(expiresAt) ? expiresAt : Number.NaN;
  if (typeof expiresAt === "string" && expiresAt.trim()) {
    if (/^\d+$/.test(expiresAt.trim())) return Number(expiresAt.trim());
    return Date.parse(expiresAt);
  }
  return Number.NaN;
}

function normalizeOauthRecord(entry) {
  if (!entry || typeof entry !== "object") return null;
  const nested = entry.oauth && typeof entry.oauth === "object" ? entry.oauth : null;
  // Also tolerate legacy flat records written by older scripts/login.mjs.
  const raw = nested ?? (typeof entry.access_token === "string" || typeof entry.refresh_token === "string" ? entry : null);
  if (!raw) return null;
  const token = typeof raw.access_token === "string" ? raw.access_token : typeof raw.token === "string" ? raw.token : "";
  const refresh_token = typeof raw.refresh_token === "string" && TOKEN_RE.test(raw.refresh_token) ? raw.refresh_token : undefined;
  const client_id = typeof raw.client_id === "string" && raw.client_id.trim() ? raw.client_id.trim() : undefined;
  const expMs = parseOauthExpiry(raw.expires_at);
  const expires_at = Number.isFinite(expMs) ? new Date(expMs).toISOString() : undefined;
  const scope = typeof raw.scope === "string" ? raw.scope : undefined;
  return { token, refresh_token, client_id, expires_at, expMs, scope };
}

export function oauthEntryFresh(record, now = Date.now()) {
  return Boolean(
    record
      && typeof record.token === "string"
      && TOKEN_RE.test(record.token)
      && Number.isFinite(record.expMs)
      && record.expMs > now + 60_000,
  );
}

/**
 * Finds the best OAuth entry for `base` across case/trailing-slash equivalent keys.
 * Prefers the first fresh access token (so an expired entry never shadows a fresh one),
 * falling back to the exact origin or newest refreshable grant.
 */
export function readOauthCredential(credentials, base, now = Date.now()) {
  if (!credentials || typeof credentials !== "object") return null;
  const origin = exchangeOrigin(base);
  const want = normalizeKey(origin);
  let refreshable = null;
  let refreshableExact = false;
  for (const [key, entry] of Object.entries(credentials)) {
    if (normalizeKey(key) !== want) continue;
    const record = normalizeOauthRecord(entry);
    if (!record) continue;
    if (oauthEntryFresh(record, now)) return { ...record, fresh: true };
    if (record.refresh_token && record.client_id) {
      const exact = key === origin;
      const newer = !refreshable
        || (exact && !refreshableExact)
        || (exact === refreshableExact && Number.isFinite(record.expMs) && (!Number.isFinite(refreshable.expMs) || record.expMs > refreshable.expMs));
      if (newer) {
        refreshable = { ...record, fresh: false };
        refreshableExact = exact;
      }
    }
  }
  return refreshable;
}

function stripLegacyOauthFields(entry) {
  if (!entry || typeof entry !== "object") return {};
  const hadLegacyFlat = typeof entry.access_token === "string" || typeof entry.refresh_token === "string";
  const { access_token: _a, refresh_token: _r, client_id: _c, scope: _s, oauth: _o, ...rest } = entry;
  // Older scripts/login.mjs wrote numeric top-level expires_at alongside flat OAuth fields.
  // Go bd unmarshals top-level expires_at as a string, so drop numeric or legacy-flat expires_at.
  if (hadLegacyFlat || (rest.expires_at !== undefined && typeof rest.expires_at !== "string")) {
    delete rest.expires_at;
  }
  return rest;
}

/**
 * Atomically saves the nested `[origin].oauth` object while preserving unrelated keys and GitHub entries,
 * cleaning legacy flat fields and duplicate-slash/case OAuth entries, and serializing grant replacement
 * under the per-origin grant lock so refresh never overwrites a newer interactive login.
 */
export async function saveOauthCredential(
  credentialsFile,
  base,
  { client_id, access_token, refresh_token, expires_at, scope },
  { holdLock = true, expectedGrant = null } = {},
) {
  const origin = exchangeOrigin(base);
  const want = normalizeKey(origin);
  const expMs = parseOauthExpiry(expires_at);
  if (!Number.isFinite(expMs)) throw new Error("OAuth token expiry is invalid");
  const isoExpiry = new Date(expMs).toISOString();
  const commit = async () => {
    let savedRecord = { token: access_token, expires_at: isoExpiry, keptNewer: false };
    await updateCredentialFile(credentialsFile, (document) => {
      const existing = document[origin] && typeof document[origin] === "object" ? document[origin] : {};
      const currentNorm = readOauthCredential(document, origin);
      if (expectedGrant) {
        // If uninstall removed credentials while refresh was in flight, never recreate them.
        if (!currentNorm) {
          throw new Error("OAuth grant was removed during refresh; credential was not restored");
        }
        if (currentNorm.client_id !== expectedGrant.client_id || currentNorm.refresh_token !== expectedGrant.refresh_token) {
          // If a concurrent interactive sign-in replaced the grant while refresh was in flight,
          // keep the newer fresh grant instead of overwriting it; otherwise abort.
          if (currentNorm.fresh) {
            savedRecord = { token: currentNorm.token, expires_at: currentNorm.expires_at, keptNewer: true };
            return document;
          }
          throw new Error("OAuth grant changed during refresh; credential was not overwritten");
        }
      }
      const sameClient = !client_id || client_id === currentNorm?.client_id;
      const nextRefresh = refresh_token ?? (sameClient ? currentNorm?.refresh_token : undefined);
      const nextScope = scope ?? (sameClient ? currentNorm?.scope : undefined);
      const rest = stripLegacyOauthFields(existing);
      // Clean stale OAuth entries from trailing-slash / case-variant keys so a spent
      // refresh_token on an older alias can never shadow the canonical origin grant.
      for (const key of Object.keys(document)) {
        if (key === origin || normalizeKey(key) !== want) continue;
        const cleaned = stripLegacyOauthFields(document[key]);
        if (Object.keys(cleaned).length === 0) delete document[key];
        else document[key] = cleaned;
      }
      document[origin] = {
        ...rest,
        oauth: {
          client_id: client_id ?? currentNorm?.client_id,
          ...(nextRefresh ? { refresh_token: nextRefresh } : {}),
          access_token,
          expires_at: isoExpiry,
          ...(nextScope ? { scope: nextScope } : {}),
        },
      };
      return document;
    });
    return { token: registerSecret(savedRecord.token), expires_at: savedRecord.expires_at, keptNewer: savedRecord.keptNewer };
  };
  return holdLock ? withOauthGrantLock(credentialsFile, origin, commit) : commit();
}

function reapDeadGrantLock(lock) {
  let owner;
  let staleByAge = false;
  try {
    const info = statSync(lock);
    staleByAge = Date.now() - info.mtimeMs > 60_000;
    owner = JSON.parse(readFileSync(lock, "utf8"));
  } catch { return; }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !/^[0-9a-f-]{36}$/.test(owner.nonce ?? "")) return;
  if (!staleByAge) {
    try { process.kill(owner.pid, 0); return; } catch (error) { if (error.code !== "ESRCH") return; }
  }
  const claim = `${lock}.reap.${owner.nonce}`;
  let claimed = false;
  try {
    linkSync(lock, claim);
    claimed = true;
    const current = JSON.parse(readFileSync(lock, "utf8"));
    if (current.pid === owner.pid && current.nonce === owner.nonce) rmSync(lock);
  } catch { /* Another caller acquired or reaped it first. */ }
  finally { if (claimed) rmSync(claim, { force: true }); }
}

async function withOauthGrantLock(credentialsFile, origin, fn) {
  mkdirSync(dirname(credentialsFile), { recursive: true, mode: 0o700 });
  const digest = createHash("sha256").update(normalizeKey(origin)).digest("hex").slice(0, 12);
  const lock = `${credentialsFile}.oauth.${digest}.lock`;
  const nonce = randomUUID();
  const candidate = `${lock}.${nonce}`;
  const owner = JSON.stringify({ pid: process.pid, nonce });
  writeFileSync(candidate, owner, { mode: 0o600, flag: "wx" });
  let held = false;
  const deadline = Date.now() + 20_000;
  try {
    while (!held) {
      try {
        linkSync(candidate, lock);
        held = true;
      } catch (error) {
        if (error.code !== "EEXIST" || Date.now() >= deadline) {
          throw new Error("OAuth credential refresh lock is busy; no token was rotated");
        }
        reapDeadGrantLock(lock);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return await fn();
  } finally {
    if (held) {
      // Share the exact `${lock}.reap.${nonce}` claim name with reapDeadGrantLock so
      // release and age-reaping are mutually exclusive (linkSync EEXIST) and a reaped
      // holder can never unlink its successor's lock.
      const releaseClaim = `${lock}.reap.${nonce}`;
      let claimed = false;
      try {
        linkSync(lock, releaseClaim);
        claimed = true;
        const current = JSON.parse(readFileSync(releaseClaim, "utf8"));
        if (current.pid === process.pid && current.nonce === nonce) rmSync(lock, { force: true });
      } catch { /* Lock already removed, replaced, or currently being reaped. */ }
      finally { if (claimed) rmSync(releaseClaim, { force: true }); }
    }
    rmSync(candidate, { force: true });
  }
}

/**
 * Resolves a fresh OAuth access token for `base`, rotating the stored refresh_token
 * under a per-grant cross-process lock when expired or when `forceRefresh` is requested.
 * Never retries an uncertain refresh response; preserves unrelated entries in credentialsFile.
 */
export async function refreshOauthCredential({ base, credentialsFile, forceRefresh = false, failedToken = null, fetchImpl = fetch, now = () => Date.now() }) {
  const origin = exchangeOrigin(base);
  const initial = readOauthCredential(readGithubCredentials(credentialsFile), origin, now());
  if (!initial) return null;
  if (!forceRefresh && initial.fresh) {
    return { token: registerSecret(initial.token), expires_at: initial.expires_at, refreshed: false };
  }
  if (!initial.refresh_token || !initial.client_id) return null;

  return withOauthGrantLock(credentialsFile, origin, async () => {
    const current = readOauthCredential(readGithubCredentials(credentialsFile), origin, now());
    if (!current) return null;
    // Another process rotated the grant while we waited for the lock.
    if (current.fresh && (!forceRefresh || (failedToken && current.token !== failedToken))) {
      return { token: registerSecret(current.token), expires_at: current.expires_at, refreshed: false };
    }
    if (!current.refresh_token || !current.client_id) return null;

    let response;
    try {
      response = await fetchImpl(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: current.refresh_token,
          client_id: current.client_id,
          resource: origin,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // Uncertain transport result: do not replay a single-use refresh token.
      throw new Error(`OAuth token refresh failed for ${origin} (network, timeout or redirect)`);
    }
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const body = await response.json();
        if (body?.error) detail += `: ${body.error}`;
      } catch {
        await response.body?.cancel().catch(() => {});
      }
      throw new Error(`OAuth token refresh refused by ${origin} (${detail})`);
    }
    const body = await response.json();
    if (typeof body?.access_token !== "string" || !TOKEN_RE.test(body.access_token)) {
      throw new Error(`OAuth token endpoint for ${origin} returned an invalid access token`);
    }
    const seconds = body.expires_in === undefined ? 3600 : Number(body.expires_in);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`OAuth token endpoint for ${origin} returned an invalid lifetime`);
    }
    const saved = await saveOauthCredential(credentialsFile, origin, {
      client_id: current.client_id,
      access_token: body.access_token,
      refresh_token: typeof body.refresh_token === "string" && TOKEN_RE.test(body.refresh_token)
        ? body.refresh_token
        : current.refresh_token,
      expires_at: now() + seconds * 1000,
      scope: typeof body.scope === "string" ? body.scope : current.scope,
    }, {
      holdLock: false,
      expectedGrant: { client_id: current.client_id, refresh_token: current.refresh_token },
    });
    return { token: saved.token, expires_at: saved.expires_at, refreshed: !saved.keptNewer };
  });
}
