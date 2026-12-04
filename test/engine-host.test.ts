// The embedded engine (src/engine.ts): a host's own store objects, a host-verified caller bound to its
// named trackers, and no operator route. These are tenant-isolation boundaries of the store.
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { handleMcpRequest, handleTrackerRequest, purgeStore, storeIn, type HostPrincipal, type TeamStore } from "../src/engine";

const namespace = env.TEAM_STORE as unknown as DurableObjectNamespace<TeamStore>;
const writer: HostPrincipal = { subject: "sites:user:owner-a", name: "Owner A", email: "owner-a@example.com", write: true, trackers: ["site"] };

async function api(store: string, principal: HostPrincipal, method: string, path: string, body?: object) {
  const response = await handleTrackerRequest(new Request(`https://host.test${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { store: storeIn(namespace, store), principal });
  return { status: response.status, body: await response.json() as any };
}

async function tool(store: string, principal: HostPrincipal, name: string, args: object) {
  const response = await handleMcpRequest(new Request("https://host.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), { store: storeIn(namespace, store), principal });
  expect(response.status).toBe(200);
  const text = await response.text();
  const data = response.headers.get("Content-Type")?.includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("")
    : text;
  return JSON.parse(data).result as { isError?: boolean; structuredContent: any };
}

it("keeps each named store apart: the same tracker in another project holds none of its issues", async () => {
  const created = await api("project-a", writer, "POST", "/t/site/v0/beads/issues", { actor: "builder", title: "Hero section", issue_type: "task" });
  expect(created.status).toBe(200);
  const id = created.body.id as string;

  expect((await api("project-a", writer, "GET", `/t/site/v0/beads/issues/${id}`)).body).toMatchObject({ id, title: "Hero section", created_by: "owner-a@example.com" });
  expect((await api("project-b", writer, "GET", `/t/site/v0/beads/issues/${id}`)).status).toBe(404);
  const elsewhere = await api("project-b", writer, "GET", "/t/site/v0/beads/issues?limit=50");
  expect(elsewhere.status).toBe(200);
  expect(JSON.stringify(elsewhere.body)).not.toContain(id);
});

it("binds the caller to the trackers the host named and to its write grant", async () => {
  expect((await api("project-a", writer, "GET", "/t/other/v0/beads/issues?limit=10")).status).toBe(403);
  const reader: HostPrincipal = { ...writer, subject: "sites:user:viewer", write: false };
  expect((await api("project-a", reader, "GET", "/t/site/v0/beads/issues?limit=10")).status).toBe(200);
  expect((await api("project-a", reader, "POST", "/t/site/v0/beads/issues", { actor: "builder", title: "refused", issue_type: "task" })).status).toBe(403);

  const context = await api("project-a", writer, "GET", "/t/site/v0/beads/context");
  expect(context.body.x_identity.verified_principal).toEqual({ subject: "sites:user:owner-a", email: "owner-a@example.com", name: "Owner A", kind: "host" });
  expect(context.body.x_identity.authorized_trackers).toEqual(["site"]);
});

it("holds a claim for the verified subject, not for a shared display name", async () => {
  const id = (await api("project-c", writer, "POST", "/t/site/v0/beads/issues", { actor: "builder", title: "Contact form", issue_type: "task" })).body.id as string;
  const other: HostPrincipal = { ...writer, subject: "sites:agent:builder-2" };
  expect((await api("project-c", writer, "POST", `/t/site/v0/beads/issues/${id}:claim`, { actor: "builder" })).status).toBe(200);
  expect((await api("project-c", other, "POST", `/t/site/v0/beads/issues/${id}:claim`, { actor: "builder" })).status).toBe(409);
});

it("serves no merge permit and fails closed on a malformed caller or store name", async () => {
  expect((await api("project-a", writer, "POST", "/t/site/v0/beads/issues/x:mergePermit", { repository: "o/r", head: "0".repeat(40), worker: "w" })).status).toBe(404);
  const store = storeIn(namespace, "project-a");
  const request = new Request("https://host.test/t/site/v0/beads/issues?limit=1");
  expect(() => handleTrackerRequest(request, { store, principal: { ...writer, trackers: [] } })).toThrow(TypeError);
  expect(() => handleTrackerRequest(request, { store, principal: { ...writer, trackers: ["Not A Tracker"] } })).toThrow(TypeError);
  expect(() => handleTrackerRequest(request, { store, principal: { ...writer, subject: "" } })).toThrow(TypeError);
  expect(() => storeIn(namespace, "")).toThrow(TypeError);
});

it("runs the governed MCP tools against the addressed store only", async () => {
  const created = await tool("project-d", writer, "beads_create", { tracker: "site", title: "Pricing page", issue_type: "task", mutation_id: "engine-1" });
  expect(created.isError).toBeFalsy();
  const id = created.structuredContent.readback.id as string;
  expect(created.structuredContent.readback).toMatchObject({ title: "Pricing page", created_by: "owner-a@example.com" });

  const ready = await tool("project-d", writer, "beads_ready", { tracker: "site" });
  expect(JSON.stringify(ready.structuredContent)).toContain(id);
  const elsewhere = await tool("project-e", writer, "beads_ready", { tracker: "site" });
  expect(JSON.stringify(elsewhere.structuredContent)).not.toContain(id);
  expect((await tool("project-d", writer, "beads_ready", { tracker: "other" })).isError).toBe(true);
});

it("erases one store completely and leaves every other store as it was", async () => {
  const kept = (await api("project-keep", writer, "POST", "/t/site/v0/beads/issues", { actor: "builder", title: "Keep me", issue_type: "task" })).body.id as string;
  const gone = (await api("project-gone", writer, "POST", "/t/site/v0/beads/issues", { actor: "builder", title: "Erase me", issue_type: "task" })).body.id as string;
  await api("project-gone", writer, "POST", `/t/site/v0/beads/issues/${gone}/comments`, { author: "builder", text: "personal note" });
  await tool("project-gone", writer, "beads_create", { tracker: "site", title: "Second", issue_type: "task", mutation_id: "purge-1" });

  await purgeStore(storeIn(namespace, "project-gone"));

  const after = await api("project-gone", writer, "GET", "/t/site/v0/beads/issues?all=true&limit=50");
  expect(after.status).toBe(200);
  expect(after.body.items).toEqual([]);
  expect((await api("project-gone", writer, "GET", `/t/site/v0/beads/issues/${gone}`)).status).toBe(404);
  const events = await api("project-gone", writer, "GET", "/t/site/v0/beads/events?since=0&limit=50");
  expect(events.status, JSON.stringify(events.body)).toBe(200);
  expect(events.body, JSON.stringify(events.body)).toMatchObject({ records: [] });
  expect((await api("project-keep", writer, "GET", `/t/site/v0/beads/issues/${kept}`)).body).toMatchObject({ id: kept, title: "Keep me" });

  // The erased store keeps working for the host: a later write starts a fresh history.
  expect((await api("project-gone", writer, "POST", "/t/site/v0/beads/issues", { actor: "builder", title: "After", issue_type: "task" })).status).toBe(200);
});
