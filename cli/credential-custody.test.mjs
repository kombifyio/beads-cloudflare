// Credential custody at the public CLI boundary (crypto): setup never prints an issued or
// provider-echoed secret and never replaces a stored key unless the store rejected it.
// Network and provider/binary processes are isolated substitutes; no Worker or database is started.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, delimiter } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const CLI = join(import.meta.dirname, "beads-cloudflare.mjs");
const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"))).version;
const BASE = "https://beads.example.com";
const AGENT = "bcf_cli_fixture_not_a_real_key";
const POLICY = { "team/project": { trackers: ["project"], oidc: { repository_id: "12345", workflow_refs: [".github/workflows/ci.yml@refs/heads/main"] } } };
const READER = { app_id: "123", installation_id: "456", repositories: ["team/project"] };

const PRELOAD = String.raw`
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const originalSpawn = childProcess.spawnSync;
const record = (value) => appendFileSync(process.env.BCF_CALLS, JSON.stringify(value) + "\n");
const answer = (stdout, status = 0, stderr = "") => ({ status, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr });
childProcess.spawnSync = (command, args, options = {}) => {
  const script = command === process.execPath ? args[0] : command;
  const cf = /[\\/]cf(?:\.exe)?$/.test(script);
  if (cf) {
    const argv = command === process.execPath ? args.slice(1) : args;
    const current = script.includes("current");
    record({ tool: "cf", current, args: argv });
    if (argv[0] === "--version") return answer(current ? "1.0.0-beta.14" : "1.0.0-beta.13");
    if (!current) throw new Error("outdated cf was selected");
    if (argv[0] === "auth") return answer({ authenticated: true, accounts: [{ id: "a".repeat(32), name: "fixture" }] });
    if (argv[0] === "workers" && argv[1] === "list") return answer(process.env.BCF_EXISTING ? [{ name: "beads-cloudflare", subdomain: { url: process.env.BCF_BASE } }] : []);
    if (argv[0] === "workers" && argv[1] === "deployments") return answer({ deployments: [{ versions: process.env.BCF_SPLIT_ROLLOUT ? [{ version_id: "active-version", percentage: 50 }, { version_id: "candidate-version", percentage: 50 }] : [{ version_id: "active-version", percentage: 100 }] }] });
    if (argv[0] === "workers" && argv[1] === "versions") {
      if (argv[2] !== "get" || argv[3] !== "active-version") throw new Error("an undeployed candidate was read instead of the active version");
      return answer(process.env.BCF_MISSING_BINDINGS ? { number: 1 } : process.env.BCF_PARTIAL_BINDINGS ? { number: 1, bindings: [{ name: "PUBLIC_ORIGIN", type: "plain_text", text: process.env.BCF_BASE }] } : { number: 1, bindings: [
      { name: "PUBLIC_ORIGIN", type: "plain_text", text: process.env.BCF_BASE },
      { name: "ADMIN_EMAILS", type: "plain_text", text: "" },
      { name: "ACCESS_ISSUER", type: "plain_text", text: "" },
      { name: "GITHUB_REPOSITORIES", type: "plain_text", text: process.env.BCF_POLICY },
      { name: "GITHUB_READ_APP", type: "plain_text", text: process.env.BCF_READER },
      { name: "OAUTH_KV", type: "kv_namespace", namespace_id: "b".repeat(32) },
    ] });
    }
    if (argv[0] === "workers" && argv[1] === "secrets") return answer([{ name: "ADMIN_TOKEN" }, { name: "COOKIE_ENCRYPTION_KEY" }]);
    if (argv[0] === "kv" && argv[2] === "list") return answer([{ title: "beads-cloudflare-oauth", id: "b".repeat(32) }]);
    if (argv[0] === "zero-trust") {
      // Access for SaaS: the application, once created, is listed; its client secret is echoed only by the create.
      const what = argv.slice(1, argv[1] === "access" ? 4 : 3).join(" ");
      const created = (() => { try { return JSON.parse(readFileSync(process.env.BCF_ACCESS_APP, "utf8")); } catch { return undefined; } })();
      if (what === "organization get") return answer({ auth_domain: "team.cloudflareaccess.com" });
      if (what === "identity-providers list") return answer([{ id: "pin", type: "onetimepin" }]);
      if (what === "access policies list") return answer(process.env.BCF_ACCESS_POLICY ? [{ id: "policy", name: "beads-cloudflare sign-in", decision: "allow", include: [{ email: { email: "admin@example.com" } }] }] : []);
      if (what === "access policies create") return answer({ id: "policy" });
      if (what === "access applications list") return answer(created ? [created] : []);
      if (what === "access applications create") {
        const app = { id: "app", name: "beads-cloudflare", type: "saas", allowed_idps: ["pin"], policies: [{ id: "policy" }], saas_app: { auth_type: "oidc", client_id: "fixture-client-id", redirect_uris: [process.env.BCF_BASE + "/callback"], grant_types: ["authorization_code_with_pkce"], scopes: ["openid", "email", "profile"] } };
        writeFileSync(process.env.BCF_ACCESS_APP, JSON.stringify(app));
        return answer({ ...app, saas_app: { ...app.saas_app, client_secret: process.env.BCF_ACCESS_SECRET } });
      }
    }
    if (argv[0] === "deploy") {
      const file = argv.indexOf("--secrets-file");
      record({ tool: "deploy", policy: options.env.BEADS_GITHUB_REPOSITORIES, reader: options.env.BEADS_GITHUB_READ_APP, issuer: options.env.BEADS_ACCESS_ISSUER, secrets: file < 0 ? [] : Object.keys(JSON.parse(readFileSync(argv[file + 1], "utf8"))) });
      if (process.env.BCF_DEPLOY_FAIL) {
        const secrets = JSON.parse(readFileSync(argv[argv.indexOf("--secrets-file") + 1], "utf8"));
        return answer("", 1, "provider error " + Object.values(secrets).join(" "));
      }
      return answer("deployed");
    }
    throw new Error("unexpected cf operation");
  }
  if (/^bd(?:\.exe)?$/.test(basename(command))) {
    record({ tool: "bd", path: command, args, base: options.env?.BEADS_CLOUDFLARE_BASE, tracker: options.env?.BEADS_CLOUDFLARE_TRACKER });
    if (args[0] === "--version") return answer(command.includes("upstream") ? "bd version 1.3.1" : "bd version 1.3.1+cloudflare." + process.env.BCF_VERSION);
    if (args.join(" ") === "--readonly ready --json") return process.env.BCF_READ_FAIL ? answer("", 1, "credential refused " + options.env.BEADS_CLOUDFLARE_TOKEN) : answer([]);
    throw new Error("unexpected bd operation");
  }
  if (/^(icacls|powershell)(\.exe)?$/i.test(basename(command))) return originalSpawn(command, args, options);
  throw new Error("unexpected external process " + command);
};
syncBuiltinESMExports();
globalThis.fetch = async (url) => {
  const address = String(url);
  if (address === "https://www.cloudflare.com/cdn-cgi/trace") return new Response("ok");
  if (address === "https://registry.npmjs.org/cf/latest") return Response.json({ version: "1.0.0-beta.14" });
  if (address === process.env.BCF_BASE + "/healthz") return Response.json({ status: "ok" });
  if (address.startsWith(process.env.BCF_BASE + "/t/") && address.endsWith("/v0/beads/context")) {
    record({ tool: "context" });
    if (process.env.BCF_CONTEXT_TRANSPORT_ERROR) throw new Error("fixture connection closed " + process.env.BCF_AGENT);
    const status = Number(process.env.BCF_CONTEXT_STATUS || 200);
    return Response.json(status === 200 ? { x_store_version: process.env.BCF_VERSION, x_min_client_version: "0.1.0" } : { code: status === 401 ? "unauthenticated" : status === 403 ? "insufficient_scope" : "internal" }, { status });
  }
  if (address === process.env.BCF_BASE + "/admin/keys") {
    record({ tool: "create-key" });
    return Response.json({ key: process.env.BCF_AGENT }, { status: 201 });
  }
  throw new Error("unexpected network request");
};
`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "bcf-credential-custody-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const preload = join(root, "external.mjs");
  writeFileSync(preload, PRELOAD);
  const calls = join(root, "calls.jsonl");
  const path = [];
  for (const label of ["bundled", "current"]) {
    const dir = join(root, label);
    const script = join(dir, "node_modules", "cf", "bin", "cf");
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, "fixture");
    if (process.platform === "win32") writeFileSync(join(dir, "cf.cmd"), '"%dp0%\\node_modules\\cf\\bin\\cf" %*');
    else writeFileSync(join(dir, "cf"), "fixture", { mode: 0o755 });
    path.push(dir);
  }
  const upstream = join(root, "upstream");
  const capable = join(root, "capable");
  for (const dir of [upstream, capable]) { mkdirSync(dir); writeFileSync(join(dir, process.platform === "win32" ? "bd.exe" : "bd"), "fixture", { mode: 0o755 }); }
  const system = process.platform === "win32" ? [join(process.env.SystemRoot, "System32"), join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0")] : [];
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"), LOCALAPPDATA: join(home, "Local"), XDG_CONFIG_HOME: join(home, ".config") };
  for (const name of Object.keys(env)) if (/^(BEADS_|BD_|ACCESS_|CLOUDFLARE_|GH_TOKEN$|GITHUB_TOKEN$|ACTIONS_ID_TOKEN_REQUEST_)/.test(name)) delete env[name];
  // setup runs the tested cf from the deploy tooling unless BEADS_CLOUDFLARE_CF names another; the fixture names the current one.
  const currentCf = process.platform === "win32" ? join(root, "current", "node_modules", "cf", "bin", "cf") : join(root, "current", "cf");
  Object.assign(env, { BEADS_CLOUDFLARE_CF: currentCf, PATH: [...path, capable, ...system].join(delimiter), BCF_CALLS: calls, BCF_BASE: BASE, BCF_VERSION: VERSION, BCF_AGENT: AGENT, BCF_POLICY: JSON.stringify(POLICY), BCF_READER: JSON.stringify(READER) });
  return {
    root, cwd, capable, upstream, env,
    run(args, extra = {}) {
      writeFileSync(calls, "");
      const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, ...args], { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 60000 });
      assert.ifError(result.error);
      return { status: result.status, output: `${result.stdout}${result.stderr}`, calls: readFileSync(calls, "utf8").split("\n").filter(Boolean).map(JSON.parse) };
    },
    config: process.platform === "win32" ? join(home, "AppData") : process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config"),
  };
}

test("setup keeps issued and provider-echoed credentials out of both output streams", (t) => {
  const f = fixture(t);
  for (const fail of [false, true]) {
    const result = f.run(["setup", "--origin", BASE, "--no-join", "--access-issuer", "https://access.example.com", "--access-client-id", "client", "--access-client-secret", "fixture-client-secret"], fail ? { BCF_DEPLOY_FAIL: "1" } : {});
    assert.equal(result.status, fail ? 1 : 0, result.output);
    const state = JSON.parse(readFileSync(join(f.config, "beads-cloudflare", "stores", "beads-cloudflare.json")));
    for (const secret of [state.admin_token, state.cookie_key, AGENT, "fixture-client-secret"]) assert.equal(result.output.includes(secret), false, "credential appeared in CLI output");
  }
});

test("setup preserves an existing key through rollout and authorization failures, replacing only a rejected credential", (t) => {
  const f = fixture(t);
  const args = ["setup", "--origin", BASE, "--no-join"];
  const initial = f.run(args);
  assert.equal(initial.status, 0, initial.output);
  const credentials = join(f.config, "beads-cloudflare", "credentials.json");
  const original = readFileSync(credentials, "utf8");
  for (const failure of [{ BCF_CONTEXT_STATUS: "503" }, { BCF_CONTEXT_TRANSPORT_ERROR: "1" }, { BCF_CONTEXT_STATUS: "403" }]) {
    const result = f.run(args, failure);
    assert.equal(result.status, 1, result.output);
    assert.ok(result.calls.some((call) => call.tool === "context"));
    assert.equal(result.calls.some((call) => call.tool === "create-key"), false, "a failed context read must not create a replacement key");
    assert.equal(readFileSync(credentials, "utf8"), original, "credential custody changed after a refused or unavailable context");
    assert.equal(result.output.includes(AGENT), false, "credential appeared in CLI output");
  }
  const recovered = f.run(args);
  assert.equal(recovered.status, 0, recovered.output);
  assert.equal(recovered.calls.some((call) => call.tool === "create-key"), false);
  assert.equal(readFileSync(credentials, "utf8"), original);
  const replacement = "bcf_cli_replacement_not_a_real_key";
  const rejected = f.run(args, { BCF_CONTEXT_STATUS: "401", BCF_AGENT: replacement });
  assert.equal(rejected.status, 0, rejected.output);
  assert.equal(rejected.calls.filter((call) => call.tool === "create-key").length, 1);
  assert.equal(JSON.parse(readFileSync(credentials, "utf8"))[BASE].token, replacement);
  assert.equal(rejected.output.includes(replacement), false);
});

test("setup --sign-in keeps the Access client secret out of the output and finishes an interrupted run without a second application", (t) => {
  const f = fixture(t);
  const secret = "fixture-access-client-secret";
  const extra = { BCF_ACCESS_APP: join(f.root, "access-app.json"), BCF_ACCESS_SECRET: secret };
  const args = ["setup", "--origin", BASE, "--no-join", "--sign-in", "--admin-email", "admin@example.com"];
  const statePath = join(f.config, "beads-cloudflare", "stores", "beads-cloudflare.json");
  // The deploy after the application was created fails and echoes the uploaded secrets: nothing is printed, the client is kept owner-only.
  const failed = f.run(args, { ...extra, BCF_DEPLOY_FAIL: "1" });
  assert.equal(failed.status, 1, failed.output);
  assert.equal(failed.calls.filter((call) => call.args?.slice(0, 4).join(" ") === "zero-trust access applications create").length, 1);
  assert.equal(failed.output.includes(secret), false, "the Access client secret appeared in CLI output");
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).access_client_secret, secret);
  // The rerun finds the application, uploads the kept client, creates no second application and then drops the copy.
  const resumed = f.run(args, { ...extra, BCF_ACCESS_POLICY: "1" });
  assert.equal(resumed.status, 0, resumed.output);
  assert.equal(resumed.calls.some((call) => call.args?.slice(0, 4).join(" ") === "zero-trust access applications create"), false, "a second Access application was created");
  const deploys = resumed.calls.filter((call) => call.tool === "deploy");
  assert.ok(deploys.some((call) => call.secrets.includes("ACCESS_CLIENT_SECRET") && call.issuer === "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/fixture-client-id"), JSON.stringify(deploys));
  assert.equal(resumed.output.includes(secret), false, "the Access client secret appeared in CLI output");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(state.access_client_secret, undefined, "the kept client copy outlived the successful deploy");
});

test("oauth credential rotation serializes concurrent callers, preserves unrelated keys and upgrades legacy flat records", async (t) => {
  const { readOauthCredential, refreshOauthCredential, saveOauthCredential } = await import("./oauth.mjs");
  const root = mkdtempSync(join(tmpdir(), "bcf-oauth-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "credentials.json");
  const expiredIso = new Date(Date.now() - 60_000).toISOString();
  const freshIso = new Date(Date.now() + 3_600_000).toISOString();

  // Expired duplicate-slash entry must not shadow a fresh normalized entry.
  const picked = readOauthCredential({
    [`${BASE}/`]: { oauth: { client_id: "c1", access_token: "expired_tok", expires_at: expiredIso } },
    [BASE]: { oauth: { client_id: "c1", access_token: "fresh_tok", expires_at: freshIso } },
  }, BASE);
  assert.equal(picked?.token, "fresh_tok");
  assert.equal(picked?.fresh, true);

  // Legacy flat record + unrelated static key, github binding and stale trailing-slash alias survive atomic rotation cleanly.
  writeFileSync(file, JSON.stringify({
    [`${BASE}/`]: { oauth: { client_id: "old-client", access_token: "stale_alias", refresh_token: "spent_refresh", expires_at: expiredIso } },
    [BASE]: {
      token: "static_agent_key",
      github: { "team/project#project": { token: "gh_key", expires_at: freshIso } },
      client_id: "client-1",
      access_token: "old_access",
      refresh_token: "old_refresh",
      expires_at: Date.now() - 10_000,
    },
    "https://other.example.com": { token: "other_key" },
  }), { mode: 0o600 });

  let tokenCalls = 0;
  const fetchImpl = async (url, init) => {
    assert.equal(url, `${BASE}/oauth/token`);
    assert.equal(init.redirect, "error");
    tokenCalls++;
    await new Promise((r) => setTimeout(r, 40));
    return new Response(JSON.stringify({
      access_token: `new_access_${tokenCalls}`,
      refresh_token: `new_refresh_${tokenCalls}`,
      expires_in: 3600,
      scope: "beads:read beads:write offline_access",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const [a, b] = await Promise.all([
    refreshOauthCredential({ base: BASE, credentialsFile: file, fetchImpl }),
    refreshOauthCredential({ base: BASE, credentialsFile: file, fetchImpl }),
  ]);
  assert.equal(tokenCalls, 1, "concurrent callers must serialize and rotate the refresh token once");
  assert.equal(a?.token, "new_access_1");
  assert.equal(b?.token, "new_access_1");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved[BASE].token, "static_agent_key");
  assert.equal(saved[BASE].github["team/project#project"].token, "gh_key");
  assert.equal(saved[BASE].oauth.access_token, "new_access_1");
  assert.equal(saved[BASE].oauth.refresh_token, "new_refresh_1");
  assert.equal(saved[BASE].access_token, undefined, "legacy flat fields are cleaned on upgrade");
  assert.equal(saved[BASE].expires_at, undefined, "legacy numeric top-level expires_at is stripped so Go bd unmarshaling stays valid");
  assert.equal(saved[`${BASE}/`], undefined, "stale trailing-slash OAuth alias is removed on save");
  assert.equal(saved["https://other.example.com"].token, "other_key");

  // saveOauthCredential also keeps unrelated fields intact.
  await saveOauthCredential(file, BASE, { client_id: "client-1", access_token: "saved_access", refresh_token: "saved_refresh", expires_at: freshIso });
  assert.equal(JSON.parse(readFileSync(file, "utf8"))[BASE].token, "static_agent_key");

  // forceRefresh on a still-fresh legacy flat record upgrades cleanly without discarding the rotated refresh token.
  const legacyFile = join(root, "legacy-fresh.json");
  writeFileSync(legacyFile, JSON.stringify({
    [BASE]: { client_id: "client-legacy", access_token: "legacy_fresh_access", refresh_token: "legacy_refresh", expires_at: Date.now() + 3_600_000 },
  }), { mode: 0o600 });
  const forced = await refreshOauthCredential({
    base: BASE,
    credentialsFile: legacyFile,
    forceRefresh: true,
    fetchImpl: async () => new Response(JSON.stringify({ access_token: "rotated_legacy_access", refresh_token: "rotated_legacy_refresh", expires_in: 3600 }), { status: 200 }),
  });
  assert.equal(forced?.token, "rotated_legacy_access");
  assert.equal(forced?.refreshed, true);
  const upgraded = JSON.parse(readFileSync(legacyFile, "utf8"));
  assert.equal(upgraded[BASE].oauth.refresh_token, "rotated_legacy_refresh");
  assert.equal(upgraded[BASE].expires_at, undefined);

  // Uninstall deleting the credentials file during an in-flight refresh aborts instead of recreating deleted credentials.
  const uninstallFile = join(root, "uninstall-race.json");
  writeFileSync(uninstallFile, JSON.stringify({
    [BASE]: { oauth: { client_id: "c-u", access_token: "old_u", refresh_token: "ref_u", expires_at: expiredIso } },
  }), { mode: 0o600 });
  await assert.rejects(
    refreshOauthCredential({
      base: BASE,
      credentialsFile: uninstallFile,
      fetchImpl: async () => {
        rmSync(uninstallFile, { force: true });
        return new Response(JSON.stringify({ access_token: "zombie_tok", refresh_token: "zombie_ref", expires_in: 3600 }), { status: 200 });
      },
    }),
    /removed during refresh/i,
  );
  assert.equal(readFileSync(join(import.meta.dirname, "..", "scripts", "login.mjs"), "utf8").includes('"beads-cloudflare", "credentials.json"'), true);
});

test("mcp-bridge pins bearer across 502 retries, never auto-keys unknown write tools, rejects mixed-tracker batches and echoes mutation_id", () => {
  const bridgeUrl = pathToFileURL(join(import.meta.dirname, "mcp-bridge.mjs")).href;
  const script = `
import assert from "node:assert/strict";
import { runBridge } from ${JSON.stringify(bridgeUrl)};
const calls = [];
let keyVersion = 1;
const resolveKey = async () => "bearer_" + keyVersion;
const fetchImpl = async (_url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ auth: init.headers.Authorization, body });
  // 1) beads_create gets 502 once, then keyVersion changes concurrently; retry MUST keep bearer_1.
  if (body?.id === 1 && calls.filter((c) => c.body?.id === 1).length === 1) {
    keyVersion = 2;
    return new Response("bad gateway", { status: 502 });
  }
  if (body?.id === 1) {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  // 2) unknown custom write tool gets 502 -> must NOT be auto-keyed or retried.
  if (body?.id === 2) {
    return new Response("bad gateway", { status: 502 });
  }
  // 3) known write tool fails all 3 attempts with 503 -> error echoes injected mutation_id + x_outcome=unknown.
  if (body?.id === 3) {
    return new Response("unavailable", { status: 503 });
  }
  throw new Error("unexpected call " + JSON.stringify(body));
};
await runBridge({ endpoint: "https://beads.example.com/mcp", key: "bearer_1", defaultTracker: "alpha", resolveKey, fetchImpl });
process.stderr.write("CALLS=" + JSON.stringify(calls) + "\\n");
`;
  const input = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "beads_create", arguments: { tracker: "alpha", title: "one" } } }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "custom_host_extension", arguments: { tracker: "alpha", x: 1 } } }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "beads_comment", arguments: { tracker: "alpha", id: "a-1", text: "hi" } } }),
    JSON.stringify([
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "beads_list", arguments: { tracker: "alpha" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "beads_list", arguments: { tracker: "beta" } } },
    ]),
  ].join("\n") + "\n";

  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { input, encoding: "utf8", timeout: 10_000 });
  assert.equal(res.status, 0, res.stderr);
  const replies = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
  const callsLine = res.stderr.trim().split("\n").find((l) => l.startsWith("CALLS="));
  const calls = JSON.parse(callsLine.slice(6));

  const id1Calls = calls.filter((c) => c.body?.id === 1);
  assert.equal(id1Calls.length, 2);
  assert.equal(id1Calls[0].auth, "Bearer bearer_1");
  assert.equal(id1Calls[1].auth, "Bearer bearer_1", "retry must not switch principals after uncertain 502");
  assert.equal(id1Calls[0].body.params.arguments.mutation_id, id1Calls[1].body.params.arguments.mutation_id);

  const id2Calls = calls.filter((c) => c.body?.id === 2);
  assert.equal(id2Calls.length, 1, "unknown write tool must not be retried");
  assert.equal(id2Calls[0].body.params.arguments.mutation_id, undefined, "unknown write tool must not get auto mutation_id");
  const reply2 = replies.find((r) => r.id === 2);
  assert.equal(reply2.error.data.x_outcome, "unknown");

  const id3Calls = calls.filter((c) => c.body?.id === 3);
  assert.equal(id3Calls.length, 3);
  const reply3 = replies.find((r) => r.id === 3);
  assert.equal(reply3.error.data.x_outcome, "unknown");
  assert.equal(reply3.error.data.mutation_id, id3Calls[0].body.params.arguments.mutation_id);

  const reply4 = replies.find((r) => r.id === 4);
  const reply5 = replies.find((r) => r.id === 5);
  assert.match(reply4.error.message, /mixed trackers/i);
  assert.match(reply5.error.message, /mixed trackers/i);
  assert.equal(calls.some((c) => Array.isArray(c.body)), false, "mixed-tracker batch must not be dispatched");
});

test("agent MCP config builders bind tracker/repository and reject malformed JSON/quoted TOML duplicates", async () => {
  const { mcpCommand, withClaudeMcp, withCodexMcp } = await import("./lib.mjs");
  const cmd = mcpCommand("0.2.20", BASE, "linux", { tracker: "proj", githubRepository: "org/repo" });
  assert.deepEqual(cmd.args.slice(-4), ["--tracker", "proj", "--github-repository", "org/repo"]);
  assert.ok(withClaudeMcp('{"mcpServers":[]}', cmd).problem);
  const toml = withCodexMcp('[mcp_servers."beads"]\ncommand = "old"\nargs = []\n\n[mcp_servers.other]\ncommand = "keep"\n', cmd);
  assert.equal((toml.match(/\[mcp_servers\.(?:beads|"beads")\]/g) ?? []).length, 1);
  assert.ok(toml.includes("[mcp_servers.other]"));
});

test("mcp-bridge preserves uncertainty across caller retries on 401, pins principalKey, and matches server write tool list", () => {
  const bridgeSrc = readFileSync(join(import.meta.dirname, "mcp-bridge.mjs"), "utf8");
  const toolsSrc = readFileSync(join(import.meta.dirname, "..", "src", "mcp", "tools.ts"), "utf8");
  const governedSrc = readFileSync(join(import.meta.dirname, "..", "src", "mcp", "governed.ts"), "utf8");
  const extractNames = (src, re) => [...src.matchAll(re)].map((m) => m[1]);
  const bridgeWrites = new Set(extractNames(
    /const IDEMPOTENT_WRITE_TOOLS = new Set\(\[([\s\S]*?)\]\);/.exec(bridgeSrc)?.[1] ?? "",
    /"([a-z_]+)"/g,
  ));
  const serverWrites = new Set([
    ...extractNames(toolsSrc, /\bwrite\("([a-z_]+)"/g),
    ...extractNames(governedSrc, /\bwrite\("([a-z_]+)"/g),
  ]);
  assert.deepEqual([...bridgeWrites].sort(), [...serverWrites].sort(), "IDEMPOTENT_WRITE_TOOLS in cli/mcp-bridge.mjs must match every server write tool");

  const bridgeUrl = pathToFileURL(join(import.meta.dirname, "mcp-bridge.mjs")).href;
  const script = `
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { runBridge } from ${JSON.stringify(bridgeUrl)};
const calls = [];
let mode = "first";
const stdin = new PassThrough();
Object.defineProperty(process, "stdin", { value: stdin });
const replies = [];
const origWrite = process.stdout.write.bind(process.stdout);
let nextStep = null;
process.stdout.write = (chunk, ...rest) => {
  for (const line of String(chunk).trim().split("\\n").filter(Boolean)) {
    const parsed = JSON.parse(line);
    replies.push(parsed);
    if (nextStep) { const fn = nextStep; nextStep = null; fn(parsed); }
  }
  return true;
};
const sendAndWait = (msg) => new Promise((resolve) => {
  nextStep = resolve;
  stdin.write(JSON.stringify(msg) + "\\n");
});
const resolveKey = async ({ forceRefresh, requiredPrincipalKey }) => {
  if (requiredPrincipalKey && mode === "switch-account-same-source") {
    return { token: "gh_other_account", principalKey: "github:org/repo#alpha" };
  }
  if (forceRefresh && requiredPrincipalKey === "github:org/repo#alpha") {
    return { token: "gh_tok_2", principalKey: "github:org/repo#alpha" };
  }
  return { token: "gh_tok_1", principalKey: "github:org/repo#alpha" };
};
const fetchImpl = async (_url, init) => {
  const body = JSON.parse(init.body);
  const auth = init.headers.Authorization;
  // Subject probe via tracker_context returns distinct subject for gh_other_account vs gh_tok_1/gh_tok_2.
  if (body.params?.name === "tracker_context") {
    const subject = auth === "Bearer gh_other_account" ? "user:bob" : "user:alice";
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { x_identity: { subject } } } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  calls.push({ id: body.id, auth, mid: body.params?.arguments?.mutation_id });
  // #1 returns HTTP 200 with structured x_outcome=unknown -> MUST stay uncertain!
  if (body.id === 1) {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, structuredContent: { code: "write_outcome_unknown", x_outcome: "unknown", mutation_id: "m-pin-1" } } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  // #2 hits 401 and resolver returns a token from a DIFFERENT account under the SAME principalKey -> MUST refuse and preserve x_outcome=unknown!
  if (body.id === 2) {
    mode = "switch-account-same-source";
    return new Response("unauthorized", { status: 401 });
  }
  // #3 hits 401 and resolver renews under the SAME verified subject (user:alice) -> succeeds with gh_tok_2!
  if (body.id === 3 && calls.filter((c) => c.id === 3).length === 1) {
    mode = "same-principal";
    return new Response("unauthorized", { status: 401 });
  }
  if (body.id === 3) {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  throw new Error("unexpected " + JSON.stringify(body));
};
const bridgePromise = runBridge({ endpoint: "https://beads.example.com/mcp", key: "gh_tok_1", initialPrincipalKey: "github:org/repo#alpha", defaultTracker: "alpha", resolveKey, fetchImpl });
// Warm verified subject for gh_tok_1 (user:alice) via tracker_context.
await sendAndWait({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "tracker_context", arguments: { tracker: "alpha" } } });
await sendAndWait({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "beads_create", arguments: { tracker: "alpha", title: "x", mutation_id: "m-pin-1" } } });
await sendAndWait({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "beads_create", arguments: { tracker: "alpha", title: "x", mutation_id: "m-pin-1" } } });
await sendAndWait({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "beads_create", arguments: { tracker: "alpha", title: "x", mutation_id: "m-pin-1" } } });
stdin.end();
await bridgePromise;
origWrite(JSON.stringify({ replies, calls }) + "\\n");
`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
  assert.equal(res.status, 0, res.stderr);
  const { replies, calls } = JSON.parse(res.stdout.trim());

  // Replay #2 hits 401 after HTTP 200 x_outcome=unknown; resolver returns a different account (user:bob) under the same source -> bridge MUST refuse AND preserve x_outcome=unknown + mutation_id!
  const reply2 = replies.find((r) => r.id === 2);
  assert.equal(reply2.error.data.x_outcome, "unknown");
  assert.equal(reply2.error.data.mutation_id, "m-pin-1");
  assert.equal(calls.some((c) => c.auth === "Bearer gh_other_account"), false, "bridge must never dispatch replay under a different verified subject");

  // Replay #3 hits 401 and resolver renews under the SAME verified subject (user:alice) -> succeeds with gh_tok_2!
  const reply3 = replies.find((r) => r.id === 3);
  assert.deepEqual(reply3.result, { ok: true });
  assert.equal(calls.filter((c) => c.id === 3).at(-1).auth, "Bearer gh_tok_2");
});
