// Browser sign-in through Cloudflare Access for SaaS (OIDC), created with cf so that nobody has to click through the
// Zero Trust dashboard: the Zero Trust organization, the One-time PIN login method, one reusable allow policy and the
// SaaS OIDC application whose client the Worker signs people in with. Every step reads first and changes only what
// differs, so a second run with the same options changes nothing (sign-in rules given on a run replace the policy's).
import { parseCfJson } from "./lib.mjs";
import { registerSecret } from "./output.mjs";

export const SIGN_IN_SCOPES = ["openid", "email", "profile"];
const GRANT = "authorization_code_with_pkce";
export const MANUAL_SIGN_IN = 'README "Optional: browser sign-in", "By hand"';

/** The OIDC issuer of an Access for SaaS application. */
export const accessIssuer = (authDomain, clientId) => `https://${authDomain}/cdn-cgi/access/sso/oidc/${clientId}`;

/** A domain for an Access e-mail-domain rule ("example.com", no @). Null when valid. */
export function domainListProblem(list) {
  const items = splitList(list);
  const bad = items.find((item) => !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(item));
  return bad ? `"${bad.slice(0, 40)}" is not a domain (write example.com, without @)` : null;
}

export const splitList = (list) => String(list ?? "").split(",").map((item) => item.trim()).filter(Boolean);

/** The Access include rules for these people: one rule per address and per e-mail domain. */
export function signInIncludes({ emails = [], domains = [] }) {
  return [
    ...[...new Set(emails.map((e) => e.toLowerCase()))].map((email) => ({ email: { email } })),
    ...[...new Set(domains.map((d) => d.toLowerCase()))].map((domain) => ({ email_domain: { domain } })),
  ];
}

const ruleKey = (rule) => (rule?.email?.email ? `email:${rule.email.email.toLowerCase()}` : rule?.email_domain?.domain ? `domain:${rule.email_domain.domain.toLowerCase()}` : JSON.stringify(rule));
const sameRules = (a = [], b = []) => {
  const left = new Set(a.map(ruleKey));
  const right = new Set(b.map(ruleKey));
  return left.size === right.size && [...left].every((key) => right.has(key));
};
const unionRules = (a = [], b = []) => {
  const seen = new Set(a.map(ruleKey));
  return [...a, ...b.filter((rule) => !seen.has(ruleKey(rule)))];
};
const union = (a = [], b = []) => [...new Set([...a, ...b])];

/** True when cf's message says the login or token may not use Access. */
export const accessDenied = (text) => /\b(401|403)\b|not[ _]authori[sz]ed|unauthori[sz]ed|authentication error|forbidden|access\.api\.error\.(?:not_authorized|forbidden|unauthorized)/i.test(text);

const permissionFix = (rerun) => [
  "sign in again with: npx --yes beads-cloudflare cf auth login   (its login includes Access); or give CLOUDFLARE_API_TOKEN the account permissions \"Access: Organizations, Identity Providers, and Groups: Edit\" and \"Access: Apps and Policies: Edit\"",
  `or create the sign-in by hand (${MANUAL_SIGN_IN}) and pass --access-issuer, --access-client-id and --access-client-secret`,
  `then run: ${rerun}`,
];

const payload = (result) => {
  const parsed = parseCfJson(result.stdout);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.result && typeof parsed.result === "object" ? parsed.result : parsed;
};

/**
 * Creates or reuses the Access sign-in for the store at `origin`. `worker` describes what the deployed Worker already
 * has ({ issuer, hasSecrets }); `kept` is the client this machine recorded when it created the application, so a run
 * that stopped before the deploy can finish later. Returns { issuer, secrets, created } (secrets: the Worker secrets to
 * upload, empty when the Worker already holds this client), or undefined after a FAILED line.
 */
export function ensureAccessSignIn({ cf, cfPages, cfProblem, report, rerun, name, origin, emails, domains, replaceRules, worker, kept, keep }) {
  const callback = new URL("/callback", origin).href;
  const denied = (what, result) => {
    report.fail("Access permission", `${what} was refused: ${cfProblem(result)}`, permissionFix(rerun));
    return undefined;
  };
  const failed = (label, what, result, fix) => (accessDenied(`${result.stderr}\n${result.stdout}`) ? denied(what, result) : (report.fail(label, `${what} failed: ${cfProblem(result)}`, fix), undefined));
  const listOf = (args, what) => {
    const listed = cfPages(args, what);
    if (listed.problem && accessDenied(listed.problem)) {
      report.fail("Access permission", listed.problem, permissionFix(rerun));
      return undefined;
    }
    if (listed.problem) {
      report.fail("sign-in", listed.problem, [`check the Cloudflare login, then run: ${rerun}`, `or create the sign-in by hand (${MANUAL_SIGN_IN})`]);
      return undefined;
    }
    return listed.items;
  };

  // 1. The Zero Trust organization: its team domain is the issuer's host. A new account gets one with a generated name.
  const organization = cf(["zero-trust", "organization", "get"]);
  let team = organization.status === 0 ? payload(organization)?.auth_domain : undefined;
  if (!team) {
    // A failed read may mean there is no organization yet: the create decides between permission and Zero Trust.
    const created = cf(["zero-trust", "organization", "create", "--name", name]);
    team = created.status === 0 ? payload(created)?.auth_domain : undefined;
    if (!team) {
      return failed("Zero Trust", "creating the Zero Trust organization", created, [
        "open Zero Trust once in the Cloudflare dashboard (https://one.dash.cloudflare.com/) and choose a plan (the Free plan is enough), so the account gets its team domain",
        `then run: ${rerun}`,
      ]);
    }
    report.ok("Zero Trust", `organization created, team domain ${team}`);
  } else report.ok("Zero Trust", `team domain ${team}`);

  // 2. One-time PIN: people sign in with a code sent to their e-mail address, no identity provider to configure.
  const providers = listOf(["zero-trust", "identity-providers", "list"], "Access login methods");
  if (!providers) return undefined;
  let pin = providers.find((p) => p?.type === "onetimepin");
  if (pin) report.ok("One-time PIN", "login method present");
  else {
    const created = cf(["zero-trust", "identity-providers", "create", "--body", JSON.stringify({ name: "One-time PIN", type: "onetimepin", config: {} })]);
    pin = created.status === 0 ? payload(created) : undefined;
    if (!pin?.id) return failed("One-time PIN", "creating the One-time PIN login method", created, `turn it on in Zero Trust, Settings, Authentication, Login methods, then run: ${rerun}`);
    report.ok("One-time PIN", "login method created");
  }

  // 3. Who may sign in: one reusable allow policy for this store. Rules given this run replace the policy's; otherwise
  // the existing rules are kept and only missing administrators are added.
  const policyName = `${name} sign-in`;
  const wanted = signInIncludes({ emails, domains });
  const policies = listOf(["zero-trust", "access", "policies", "list"], "Access policies");
  if (!policies) return undefined;
  let policy = policies.find((p) => p?.name === policyName);
  if (!policy && !wanted.length) {
    report.fail("sign-in", "nobody would be allowed to sign in", [`name the people with --admin-email you@example.com (more with --sign-in-email or --sign-in-domain), then run: ${rerun}`]);
    return undefined;
  }
  const include = policy && !replaceRules ? unionRules(policy.include, wanted) : wanted;
  if (policy && sameRules(policy.include, include) && policy.decision === "allow") report.ok("Access policy", `"${policyName}" allows ${describe(include)}`);
  else {
    // An update replaces the policy: its other settings are sent back unchanged, without the read-only fields.
    const { id: _pid, uid: _puid, created_at: _pc, updated_at: _pu, version: _pv, app_count: _pa, reusable: _pr, ...others } = policy ?? {};
    const body = { ...others, name: policyName, decision: "allow", include, exclude: policy?.exclude ?? [], require: policy?.require ?? [] };
    const result = policy ? cf(["zero-trust", "access", "policies", "update", policy.id, "--body", JSON.stringify(body)]) : cf(["zero-trust", "access", "policies", "create", "--body", JSON.stringify(body)]);
    const saved = result.status === 0 ? payload(result) : undefined;
    if (!saved?.id) return failed("Access policy", `${policy ? "updating" : "creating"} the Access policy "${policyName}"`, result, `check the Cloudflare login, then run: ${rerun}`);
    report.ok("Access policy", `"${policyName}" ${policy ? "updated" : "created"}, allows ${describe(include)}`);
    policy = saved;
  }

  // 4. The SaaS OIDC application. Found by its redirect address first (a hand-made one is reused), then by name.
  const apps = listOf(["zero-trust", "access", "applications", "list"], "Access applications");
  if (!apps) return undefined;
  const saas = apps.filter((a) => a?.type === "saas" && a.saas_app?.auth_type === "oidc");
  const byRedirect = saas.find((a) => a.saas_app.redirect_uris?.includes(callback));
  const app = byRedirect ?? saas.find((a) => a.name === name);
  if (!app) {
    const body = {
      name,
      type: "saas",
      app_launcher_visible: false,
      allowed_idps: [pin.id],
      auto_redirect_to_identity: true,
      session_duration: "24h",
      policies: [{ id: policy.id, precedence: 1 }],
      saas_app: { auth_type: "oidc", redirect_uris: [callback], grant_types: [GRANT], scopes: SIGN_IN_SCOPES },
    };
    const created = cf(["zero-trust", "access", "applications", "create", "--body", JSON.stringify(body)]);
    const result = created.status === 0 ? payload(created) : undefined;
    const clientId = result?.saas_app?.client_id;
    const clientSecret = result?.saas_app?.client_secret;
    if (!clientId || !clientSecret) return failed("Access application", `creating the Access application "${name}"`, created, [`check the Cloudflare login, then run: ${rerun}`, `or create it by hand (${MANUAL_SIGN_IN})`]);
    registerSecret(clientSecret);
    try {
      keep({ access_client_id: clientId, access_client_secret: clientSecret });
    } catch (error) {
      report.fail("sign-in client", `the Access application "${name}" was created, but its client could not be kept on this machine: ${error.message}`, [
        "Access shows the secret only once, so this application cannot be used",
        `make the setup state directory writable, delete the application (npx --yes beads-cloudflare cf zero-trust access applications delete ${result.id}), then run: ${rerun}`,
      ]);
      return undefined;
    }
    report.ok("Access application", `"${name}" created (SaaS, OIDC, redirect ${callback})`);
    return { issuer: accessIssuer(team, clientId), secrets: { ACCESS_CLIENT_ID: clientId, ACCESS_CLIENT_SECRET: clientSecret }, created: true };
  }

  // An existing application: bring its redirect, grant, scopes, policy and login method in line, keeping what else it has.
  const current = app.saas_app;
  const issuer = accessIssuer(team, current.client_id);
  const drift = [
    !current.redirect_uris?.includes(callback) && "redirect",
    !current.grant_types?.includes(GRANT) && "grant",
    !SIGN_IN_SCOPES.every((s) => current.scopes?.includes(s)) && "scopes",
    !(app.policies ?? []).some((p) => p?.id === policy.id) && "policy",
    app.allowed_idps?.length && !app.allowed_idps.includes(pin.id) && "login method",
  ].filter(Boolean);
  if (drift.length) {
    const { id: _id, uid: _uid, aud: _aud, created_at: _c, updated_at: _u, policies: had = [], saas_app: _s, ...rest } = app;
    const { public_key: _pk, client_secret: _cs, created_at: _sc, updated_at: _su, ...saasRest } = current;
    const refs = had.filter((p) => p?.id).map((p, index) => ({ id: p.id, precedence: p.precedence ?? index + 1 }));
    if (!refs.some((p) => p.id === policy.id)) refs.push({ id: policy.id, precedence: Math.max(0, ...refs.map((p) => p.precedence)) + 1 });
    const body = {
      ...rest,
      allowed_idps: app.allowed_idps?.length ? union(app.allowed_idps, [pin.id]) : [],
      policies: refs,
      saas_app: { ...saasRest, redirect_uris: union(current.redirect_uris, [callback]), grant_types: union(current.grant_types, [GRANT]), scopes: union(current.scopes, SIGN_IN_SCOPES) },
    };
    const updated = cf(["zero-trust", "access", "applications", "update", app.id, "--body", JSON.stringify(body)]);
    if (updated.status !== 0) return failed("Access application", `updating the Access application "${app.name}" (${drift.join(", ")})`, updated, `check the Cloudflare login, then run: ${rerun}`);
    if (payload(updated)?.saas_app?.client_id && payload(updated).saas_app.client_id !== current.client_id) {
      report.fail("Access application", `updating "${app.name}" changed its client id`, [`run: ${rerun}`]);
      return undefined;
    }
    report.ok("Access application", `"${app.name}" updated (${drift.join(", ")})`);
  } else report.ok("Access application", `reusing "${app.name}"`);

  // Access shows a client secret once, at creation. The Worker already holding this client, or this machine having
  // recorded it, is enough; otherwise nothing can recover the secret.
  if (worker.issuer === issuer && worker.hasSecrets) return { issuer, secrets: {}, created: false };
  // Sign-in was turned off (--no-sign-in clears only the issuer binding): the Worker's secrets are this store's own client.
  // Only an application that already redirected to this store can be the client the Worker kept.
  if (!worker.issuer && worker.hasSecrets && byRedirect) {
    report.info("note: the Worker still holds the client from before sign-in was turned off; it is used again");
    return { issuer, secrets: {}, created: false };
  }
  if (kept?.access_client_id === current.client_id && kept.access_client_secret) {
    registerSecret(kept.access_client_secret);
    return { issuer, secrets: { ACCESS_CLIENT_ID: kept.access_client_id, ACCESS_CLIENT_SECRET: kept.access_client_secret }, created: false };
  }
  report.fail("sign-in client", `the Access application "${app.name}" exists, but neither the Worker nor this machine holds its client secret (Access shows it only once)`, [
    `pass it with --access-client-secret <secret> (and --access-client-id ${current.client_id} --access-issuer ${issuer}) if you have it`,
    `or delete that application (npx --yes beads-cloudflare cf zero-trust access applications delete ${app.id}) so setup creates a new one`,
    `then run: ${rerun}`,
  ]);
  return undefined;
}

function describe(include) {
  const parts = include.map((rule) => rule.email?.email ?? (rule.email_domain?.domain && `@${rule.email_domain.domain}`) ?? Object.keys(rule)[0]);
  return parts.length > 4 ? `${parts.slice(0, 4).join(", ")} and ${parts.length - 4} more` : parts.join(", ");
}
