import { providerFor } from "./auth/provider";
import { protectedResourceMetadata, withStoreResource } from "./auth/resource";
import { handleDashboardSession } from "./dashboard/session";
import { dashboardPage } from "./dashboard/page";
import { dashboardScript } from "./dashboard/client";
import { dispatchScheduled } from "./scheduled";

export { TeamStore } from "./tracker/team-store";

export default {
  async fetch(request, env, ctx) {
    const session = await handleDashboardSession(request, env, ctx);
    if (session) return session;
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && ['/', '/dashboard', '/dashboard/', '/dashboard/app.js'].includes(path)) {
      const script = path === '/dashboard/app.js';
      return new Response(script ? dashboardScript : dashboardPage(env.PUBLIC_ORIGIN), {headers:{
        'Content-Type':script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
        // Form logout needs the real same-origin Origin; no-referrer turns it into null.
        'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'same-origin',
        'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      }});
    }
    const metadata = protectedResourceMetadata(request, env);
    if (metadata) return metadata;
    return providerFor(env).fetch(await withStoreResource(request, env), env, ctx);
  },
  async scheduled(event, env) {
    await dispatchScheduled(event.cron, env);
  },
} satisfies ExportedHandler<Env>;
