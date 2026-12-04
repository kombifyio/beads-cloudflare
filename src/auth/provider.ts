import OAuthProvider, {
  type OAuthProviderOptions,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import { handleAdmin } from "../admin/endpoint";
import { handleMcp } from "../mcp/endpoint";
import { registerPortfolio } from "../mcp/portfolio";
import { handleTracker } from "../http/endpoint";
import { handlePortfolio } from "../dashboard/endpoint";
import { handleActionablePortfolio } from "../portfolio/endpoint";
import { operatorHost, storeFor } from "../store";
import { resolveExternalToken } from "./external";
import { authHandler } from "./handler";
import { mergeBatchRepositories, signedInTrackers } from "./github";
import { SCOPE_READ, SCOPES_SUPPORTED, type Principal } from "./scopes";

export type ApiContext = OAuthResourceContext<Principal>;

/** OAuth grants carry no tracker list of their own; the repository policy bounds them (keys keep theirs). */
export function withTrackerPolicy(env: Env, ctx: ApiContext): ApiContext {
  if (ctx.props.kind) return ctx;
  const trackers = signedInTrackers(env);
  return trackers ? { ...ctx, props: { ...ctx.props, trackers } } : ctx;
}

type ApiFetch = (request: Request, env: Env, ctx: ApiContext) => Promise<Response>;
const api = (handler: ApiFetch) => ({
  fetch: (request: Request, e: Env, ctx: ExecutionContext) => handler(request, e, withTrackerPolicy(e, ctx as unknown as ApiContext)),
});

export function providerOptions(env: Env): OAuthProviderOptions<Env> {
  return {
    apiHandlers: {
      "/portfolio/actionable": api(handleActionablePortfolio),
      "/portfolio/": api(handlePortfolio),
      "/mcp": api((request, e, ctx) => handleMcp(request, { store: storeFor(e), extend: (server, deps) => registerPortfolio(server, deps, e) }, ctx)),
      "/t/": api((request, e, ctx) => handleTracker(request, { ...operatorHost(e), batchRepositories: () => mergeBatchRepositories(e) }, ctx)),
      "/admin/": { fetch: (request, e, ctx) => handleAdmin(request, e, ctx as unknown as ApiContext) },
    },
    defaultHandler: authHandler as unknown as ExportedHandler<Env>,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: SCOPES_SUPPORTED,
    requiredScopes: [SCOPE_READ],
    resolveExternalToken,
    accessTokenTTL: 3600,
    // Humans sign in rarely: the grant has no absolute expiry and slides 90 days from each refresh.
    refreshTokenTTL: undefined,
    refreshTokenIdleTTL: 90 * 86400,
    resourceMetadata: {
      resource: env.PUBLIC_ORIGIN,
      authorization_servers: [env.PUBLIC_ORIGIN],
    },
  };
}

let cached: { origin: string; provider: OAuthProvider<Env> } | undefined;

/** The provider is built from env (the origin is deployment configuration) once per isolate. */
export function providerFor(env: Env): OAuthProvider<Env> {
  if (cached?.origin !== env.PUBLIC_ORIGIN) {
    cached = { origin: env.PUBLIC_ORIGIN, provider: new OAuthProvider<Env>(providerOptions(env)) };
  }
  return cached.provider;
}
