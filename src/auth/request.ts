// What a tracker or MCP request knows about its caller, independent of how it was authenticated: this
// Worker's OAuth provider and key lookup (src/auth/provider.ts) or a host that embeds the engine (src/engine.ts).
import { insufficientScope, type OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";
import { effectiveScopes, SCOPE_IMPORT, SCOPE_READ, SCOPE_WRITE, type Principal } from "./scopes";

export interface RequestAuth {
  /** The verified principal. */
  readonly props: Principal;
  /** Facts about the presented credential: scopes, expiry, audience. */
  readonly auth: OAuthResourceAuth;
}

/** Why a request is refused for scope: the step-up response of the library, or undefined when allowed. */
export function scopeRefusal(ctx: RequestAuth, needsWrite: boolean, needsImport = false): Response | undefined {
  const needed = needsImport ? [SCOPE_READ, SCOPE_WRITE, SCOPE_IMPORT] : needsWrite ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ];
  const held = effectiveScopes(ctx.props, ctx.auth.scope);
  return needed.every((scope) => held.includes(scope)) ? undefined : insufficientScope(ctx.auth, needed);
}
