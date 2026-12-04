// Default handler of the OAuthProvider: owns /authorize and /callback and a public liveness probe.
// Sign-in happens upstream in Cloudflare Access; this Worker is the authorization server for MCP
// and API clients, so consent is asked per client before the Access redirect.
import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { accessConfigured, authorizeUrl, exchangeCode, randomToken } from "./access";
import { SCOPE_READ, SCOPES_SUPPORTED, type Principal } from "./scopes";
import { exchangeGithub, signedInTrackers } from "./github";

type EnvWithProvider = Env & { OAUTH_PROVIDER: OAuthHelpers };

interface UpstreamData {
  verifier: string;
  nonce: string;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

// The consent page in the browser's language (English unless it prefers German, like the dashboard).
const CONSENT = {
  en: {
    title: (n: string) => `Allow ${n} access?`,
    heading: (n: string, store: string) => `${n} wants to use the Beads trackers on <strong>${store}</strong>`,
    published: (d: string) => `Published by <strong>${d}</strong>.`,
    unverified: "This app registered itself; its name is not verified.",
    sendTo: (h: string) => `Access will be sent to <strong>${h}</strong>.`,
    loopback: "<strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting it.",
    trackersTitle: "Trackers",
    trackersAll: "Every tracker on this store.",
    trackersSome: (n: number) => `The ${n === 1 ? "tracker" : `${n} trackers`} this store's repository policy maps (names are not shown before sign-in).`,
    trackersNone: "None: the store's repository policy cannot be read, so no tracker is reachable.",
    scopesTitle: "What it may do",
    scopes: {
      "beads:read": "Read beads: ready work, lists, search, details (always included).",
      "beads:write": "Create, update, comment on, block and close beads.",
      offline_access: "Stay connected without signing in again (up to 90 days of inactivity).",
    } as Record<string, string>,
    next: "Next, you sign in with Cloudflare Access; the app then acts as you. <strong>Finish that sign-in within 5 minutes, in this tab</strong> (an e-mailed code goes into the page that asks for it): Access keeps the link back to this store only that long, and a later sign-in ends on an Access page instead. Then start again from the app.",
    allow: (n: string) => `Allow ${n}`,
    deny: "Deny",
  },
  de: {
    title: (n: string) => `${n} Zugriff erlauben?`,
    heading: (n: string, store: string) => `${n} möchte die Beads-Tracker auf <strong>${store}</strong> nutzen`,
    published: (d: string) => `Herausgegeben von <strong>${d}</strong>.`,
    unverified: "Diese App hat sich selbst registriert; ihr Name ist nicht geprüft.",
    sendTo: (h: string) => `Der Zugriff geht an <strong>${h}</strong>.`,
    loopback: "<strong>Der Zugriff geht an eine App auf diesem Computer.</strong> Nur fortfahren, wenn die Verbindung gerade dort gestartet wurde.",
    trackersTitle: "Tracker",
    trackersAll: "Alle Tracker dieses Stores.",
    trackersSome: (n: number) => `${n === 1 ? "Der Tracker" : `Die ${n} Tracker`}, die die Repository-Richtlinie dieses Stores zuordnet (Namen erscheinen nicht vor der Anmeldung).`,
    trackersNone: "Keine: die Repository-Richtlinie des Stores ist nicht lesbar, daher ist kein Tracker erreichbar.",
    scopesTitle: "Was die App darf",
    scopes: {
      "beads:read": "Beads lesen: bereite Arbeit, Listen, Suche, Details (immer enthalten).",
      "beads:write": "Beads anlegen, ändern, kommentieren, blockieren und schließen.",
      offline_access: "Verbunden bleiben, ohne sich erneut anzumelden (bis zu 90 Tage ohne Nutzung).",
    } as Record<string, string>,
    next: "Danach folgt die Anmeldung über Cloudflare Access; die App handelt dann im eigenen Namen. <strong>Die Anmeldung innerhalb von 5 Minuten in diesem Tab abschließen</strong> (ein per E-Mail gesendeter Code gehört in die Seite, die ihn abfragt): Access hält die Verbindung zu diesem Store nur so lange, eine spätere Anmeldung endet auf einer Access-Seite. Dann in der App neu beginnen.",
    allow: (n: string) => `${n} erlauben`,
    deny: "Ablehnen",
  },
};

function consentLanguage(request: Request): keyof typeof CONSENT {
  const first = (request.headers.get("Accept-Language") ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  return first.startsWith("de") ? "de" : "en";
}

function consentPage(details: ConsentDescription, handle: string, env: Env, language: keyof typeof CONSENT): string {
  const c = CONSENT[language];
  const name = escapeHtml(details.clientName);
  const store = escapeHtml(new URL(env.PUBLIC_ORIGIN).host);
  const origin = details.clientDomain ? c.published(escapeHtml(details.clientDomain)) : c.unverified;
  const requested = new Set(details.scope);
  // Only when a client omitted scope completely, pre-check all supported scopes.
  // An explicit least-privilege request (e.g. scope=beads:read) keeps beads:write
  // unchecked, while offline_access is pre-checked so interactive connectors can
  // stay signed in without granting any extra write permissions.
  const defaultAll = requested.size === 0;
  const scopes = SCOPES_SUPPORTED.map((scope) => {
    const mandatory = scope === SCOPE_READ;
    const checked = mandatory || defaultAll || scope === "offline_access" || requested.has(scope) ? "checked" : "";
    // A disabled checkbox is not submitted; the read scope is added server-side.
    return `<li><label><input type="checkbox" name="scope" value="${escapeHtml(scope)}" ${checked} ${
      mandatory ? "disabled" : ""
    }> ${escapeHtml(c.scopes[scope] ?? scope)} <code>${escapeHtml(scope)}</code></label></li>`;
  }).join("");
  const reachable = signedInTrackers(env);
  const trackers = reachable === undefined
    ? `<p>${c.trackersAll}</p>`
    : reachable.length === 0
      ? `<p>${c.trackersNone}</p>`
      // Not the names: this page is shown before sign-in, and registration is open to anyone.
      : `<p>${c.trackersSome(reachable.length)}</p>`;
  const loopback = details.redirectIsLoopback ? `<p class="warn">${c.loopback}</p>` : "";
  return `<!doctype html>
<html lang="${language}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${c.title(name)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#16181c}h1{font-size:1.35rem;line-height:1.3}h2{font-size:1rem;margin:1.25rem 0 .25rem}ul{padding-left:1.1rem;margin:.25rem 0}li{margin:.25rem 0;list-style:none}ul ul,ul li li{list-style:disc}code{font-size:.85em;color:#45484f}.muted{color:#6b6e76}.warn{background:#fdf4dc;padding:.5rem .75rem;border-radius:6px}button{font:inherit;padding:.5rem 1rem;border-radius:6px;border:1px solid #cfcdc5;background:#fff}button[value=approve]{background:#2a78d6;border-color:#2a78d6;color:#fff}</style>
<h1>${c.heading(name, store)}</h1>
<p class="muted">${origin} ${c.sendTo(escapeHtml(details.redirectHost))}</p>
${loopback}
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <h2>${c.trackersTitle}</h2>
  ${trackers}
  <h2>${c.scopesTitle}</h2>
  <ul>${scopes}</ul>
  <p class="muted">${c.next}</p>
  <p><button name="decision" value="approve">${c.allow(name)}</button> <button name="decision" value="deny">${c.deny}</button></p>
</form>`;
}

const text = (message: string, status: number) =>
  new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

export const authHandler = {
  async fetch(request: Request, env: EnvWithProvider): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/auth/github" && request.method === "POST") return exchangeGithub(request, env);
    try {
      if (url.pathname === "/healthz" && request.method === "GET") {
        return Response.json({ status: "ok" });
      }
      if (["/authorize", "/callback"].includes(url.pathname) && !accessConfigured(env)) {
        return text(
          "Sign-in is not configured on this deployment, so only agent API keys can be used. " +
            "An administrator can set ACCESS_ISSUER, ACCESS_CLIENT_ID and ACCESS_CLIENT_SECRET (see the README).",
          503,
        );
      }
      if (url.pathname === "/authorize" && request.method === "GET") return await showConsent(request, env);
      if (url.pathname === "/authorize" && request.method === "POST") return await decide(request, env);
      if (url.pathname === "/callback" && request.method === "GET") return await callback(request, env);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError) return text(error.description ?? "Authorization failed.", 400);
      if (error instanceof CimdFetchError) return text("This app could not be verified.", 400);
      console.error("auth handler failure", error instanceof Error ? error.message : error);
      return text("Sign-in failed.", 500);
    }
    return text("Not found", 404);
  },
};

async function showConsent(request: Request, env: EnvWithProvider): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(consentPage(details, consent.handle, env, consentLanguage(request)), { headers: consent.headers });
}

async function decide(request: Request, env: EnvWithProvider): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const supported = new Set<string>(SCOPES_SUPPORTED);
  const scope = [...new Set([SCOPE_READ, ...form.getAll("scope").map(String).filter((s) => supported.has(s))])];
  const approved = await oauth.approveConsent(request, handle, { scope });
  const data: UpstreamData = { verifier: randomToken() + randomToken(), nonce: randomToken() };
  const { state, headers } = await oauth.beginUpstream(approved.request, { data, headers: approved.headers });
  headers.set("Location", await authorizeUrl(env, { state, ...data }));
  return new Response(null, { status: 302, headers });
}

async function callback(request: Request, env: EnvWithProvider): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const { request: original, data, headers } = await oauth.finishUpstream<UpstreamData>(request);
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  if (params.get("error") || !code) {
    headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  }
  const identity = await exchangeCode(env, { code, verifier: data.verifier, nonce: data.nonce });
  const props: Principal = { sub: identity.sub, email: identity.email, name: identity.name };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: encodeURIComponent(identity.sub),
    metadata: { label: identity.name },
    scope: original.scope,
    props,
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}
