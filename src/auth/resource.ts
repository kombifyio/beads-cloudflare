// RFC 8707 resource indicators. The store is one protected resource, its origin, which /mcp, the tracker API and the
// portfolio routes share. MCP clients may name the endpoint they were given instead (https://<store>/mcp, the
// canonical MCP server URI); RFC 8707 section 2.2 lets the authorization server map that value to the more general
// resource. Only that exact address is mapped, so the token audience stays the origin and no grant gets broader.

import { SCOPES_SUPPORTED } from "./scopes";

const ENDPOINTS = new Set(["/authorize", "/oauth/token"]);
const RESOURCE_METADATA_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/mcp/",
]);

/** RFC 9728 Protected Resource Metadata advertising all supported scopes (read, write, offline_access) for both root and /mcp. */
export function protectedResourceMetadata(request: Request, env: Env): Response | undefined {
  if (!env.PUBLIC_ORIGIN) return undefined;
  const path = new URL(request.url).pathname;
  if (!RESOURCE_METADATA_PATHS.has(path)) return undefined;
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
    "Access-Control-Max-Age": "86400",
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (request.method !== "GET") return undefined;
  const origin = env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const resource = path.startsWith("/.well-known/oauth-protected-resource/mcp") ? `${origin}/mcp` : origin;
  return Response.json(
    {
      resource,
      authorization_servers: [origin],
      scopes_supported: SCOPES_SUPPORTED,
      bearer_methods_supported: ["header"],
    },
    {
      headers: {
        ...corsHeaders,
        "Cache-Control": "public, max-age=300",
      },
    },
  );
}

function mapped(value: string, origin: string): string {
  const base = origin.replace(/\/+$/, "");
  return value === `${base}/mcp` || value === `${base}/mcp/` ? base : value;
}

function rewrite(params: URLSearchParams, origin: string): boolean {
  const values = params.getAll("resource");
  const next = values.map((value) => mapped(value, origin));
  if (next.every((value, i) => value === values[i])) return false;
  params.delete("resource");
  for (const value of next) params.append("resource", value);
  return true;
}

/** The request with an MCP endpoint resource indicator mapped to the store's resource; unchanged otherwise. */
export async function withStoreResource(request: Request, env: Env): Promise<Request> {
  const url = new URL(request.url);
  if (!ENDPOINTS.has(url.pathname) || !env.PUBLIC_ORIGIN) return request;
  if (request.method === "GET" && rewrite(url.searchParams, env.PUBLIC_ORIGIN)) return new Request(url, request);
  const type = request.headers.get("Content-Type") ?? "";
  if (request.method === "POST" && url.pathname === "/oauth/token" && type.startsWith("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(await request.clone().text());
    if (rewrite(params, env.PUBLIC_ORIGIN)) {
      const headers = new Headers(request.headers);
      headers.delete("Content-Length");
      return new Request(request.url, { method: "POST", headers, body: params.toString() });
    }
  }
  return request;
}
