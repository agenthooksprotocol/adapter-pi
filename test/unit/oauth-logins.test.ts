// Unit tests for Logins + PiOAuthClientProvider against an in-process OAuth 2.1 AS.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auth, UnauthorizedError } from "agenthooksprotocol/oauth";
import { unseen } from "../../src/adapter.ts";
import { Logins, type LoginHost } from "../../src/oauth/index.ts";

const root = mkdtempSync(join(tmpdir(), "ahp-pi-logins-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ISSUER = "https://as.test";
const ID = "org.example.protected";

function server() {
  const codes = new Map<string, { redirect: string; client: string }>();
  const state = { granted: "hooks admin", registrations: 0, refreshes: 0, down: false };
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (state.down) return new Response("down", { status: 503 });
    if (url.pathname === "/.well-known/oauth-protected-resource/ahp") {
      return Response.json({ resource: `${ISSUER}/ahp`, authorization_servers: [ISSUER] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        registration_endpoint: `${ISSUER}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
      });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      const metadata = (await request.json()) as Record<string, unknown>;
      return Response.json(
        { ...metadata, client_id: `client-${++state.registrations}`, token_endpoint_auth_method: "none" },
        { status: 201 },
      );
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const grantType = form.get("grant_type");
      if (grantType === "authorization_code") {
        const entry = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (!entry || entry.redirect !== form.get("redirect_uri") || entry.client !== form.get("client_id")) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: `token-${crypto.randomUUID()}`,
          refresh_token: `refresh-${crypto.randomUUID()}`,
          token_type: "Bearer",
          expires_in: 3600,
          scope: state.granted,
        });
      }
      if (grantType === "refresh_token") {
        state.refreshes++;
        return Response.json({
          access_token: `refreshed-${crypto.randomUUID()}`,
          refresh_token: form.get("refresh_token"),
          token_type: "Bearer",
          expires_in: 3600,
          scope: state.granted,
        });
      }
      if (grantType === "client_credentials") {
        if (!request.headers.get("authorization")?.startsWith("Basic ")) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        return Response.json({
          access_token: `cc-${crypto.randomUUID()}`,
          token_type: "Bearer",
          expires_in: 3600,
          scope: form.get("scope") ?? "hooks",
        });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    return new Response("not found", { status: 404 });
  };
  return {
    state,
    fetchFn,
    consent(link: string): string {
      const authorize = new URL(link);
      const code = crypto.randomUUID();
      codes.set(code, {
        redirect: authorize.searchParams.get("redirect_uri")!,
        client: authorize.searchParams.get("client_id")!,
      });
      const back = new URL(authorize.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", authorize.searchParams.get("state")!);
      return back.href;
    },
  };
}

class Host implements LoginHost {
  hasUI = true;
  readonly notes: string[] = [];
  lines: string[] | undefined;
  readonly prompts: ((value: string | undefined) => void)[] = [];
  onOpen: (url: string) => void = () => {};
  notify(text: string): void {
    this.notes.push(text);
  }
  widget(lines: string[] | undefined): void {
    this.lines = lines;
  }
  input(_title: string, _placeholder: string, signal: AbortSignal): Promise<string | undefined> {
    return new Promise((resolve) => {
      this.prompts.push(resolve);
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
  }
  open(url: string): void {
    this.onOpen(url);
  }
  log(): void {}
  link(): string | undefined {
    return this.lines?.[0]?.replace(`Sign in to ${ID}: `, "");
  }
}

async function until(check: () => unknown, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function setup(scopes: string[] | undefined = ["hooks", "admin"], extra: Record<string, unknown> = {}) {
  const as = server();
  const host = new Host();
  const backend = {
    id: ID,
    transport: { type: "http", url: `${ISSUER}/ahp` },
    oauth: { issuer: ISSUER, registration: true, ...(scopes ? { scopes } : {}) },
    subscriptions: [{ mode: "observe", events: ["*"], content: { default: "body" } }],
    ...extra,
  };
  const logins = new Logins(host, mkdtempSync(join(root, "agent-")), [backend], { fetch: as.fetchFn });
  return { as, host, logins };
}

const redirectOf = (link: string) => new URL(link).searchParams.get("redirect_uri")!;
const stateOf = (link: string) => new URL(link).searchParams.get("state")!;

test("login via loopback callback stores tokens, reports authorized, and logout clears them", async () => {
  const { as, host, logins } = setup();
  logins.markNeeded(ID);
  logins.turnStart();
  await until(() => host.link(), "the sign-in link");
  const link = host.link()!;

  const res = await fetch(as.consent(link));
  expect(res.status).toBe(200);
  expect(await res.text()).toContain(`Signed in to ${ID}.`);
  expect(host.notes).toContain(`Signed in to ${ID}.`);
  expect(host.link()).toBeUndefined();

  await logins.command(`status ${ID}`);
  expect(host.notes.at(-1)).toBe(`${ID}: authorized`);

  await logins.command(`logout ${ID}`);
  expect(host.notes.at(-1)).toBe(`Signed out of ${ID}.`);
  expect(await logins.store.get(ID)).toBeUndefined();
  await logins.close();
});

test("bad paste or wrong state leaves the login waiting; valid paste signs in", async () => {
  const { as, host, logins } = setup();
  const done = logins.command(`login ${ID}`);
  await until(() => host.prompts.length === 1, "the paste box");
  const link = host.link()!;

  // Pasting the sign-in link itself is rejected before completing.
  host.prompts[0]!(link);
  await until(() => host.prompts.length === 2, "the paste box again");
  expect(host.notes.some((note) => note.startsWith("That is not where the browser ended."))).toBe(true);
  expect(host.link()).toBe(link);

  // Pasting a callback with another state leaves the login waiting.
  host.prompts[1]!(`${redirectOf(link)}?code=x&state=older`);
  await until(() => host.prompts.length === 3, "the paste box a third time");
  expect(host.notes.at(-1)).toBe(`That address is from another sign-in to ${ID}; this one is still waiting.`);
  expect(host.link()).toBe(link);

  // Real redirect completes sign-in.
  host.prompts[2]!(as.consent(link));
  await done;
  expect(host.notes.at(-1)).toBe(`Signed in to ${ID}.`);
  expect(host.link()).toBeUndefined();
});

test("an OAuth error callback ends the login cleanly", async () => {
  const { host, logins } = setup();
  logins.markNeeded(ID);
  logins.turnStart();
  await until(() => host.link(), "the sign-in link");
  const link = host.link()!;

  const denied = await fetch(`${redirectOf(link)}?error=access_denied&state=${stateOf(link)}`);
  expect(denied.status).toBe(400);
  await until(() => !host.link(), "the refused login to end");
  expect(host.notes.at(-1)).toContain("access_denied");
  await logins.close();
});

test("a step-up scope replaces a sign-in already showing", async () => {
  const { as, host, logins } = setup(["hooks"]);
  logins.markNeeded(ID);
  logins.turnStart();
  await until(() => host.link(), "the first link");
  const first = host.link()!;

  logins.markNeeded(ID, "admin");
  logins.turnStart();
  await until(() => host.link() && host.link() !== first, "a link for the step-up");
  // The first listener is closed.
  await expect(fetch(as.consent(first))).rejects.toThrow();
  expect(new URL(host.link()!).searchParams.get("scope")).toContain("admin");
  await logins.close();
});

test("/ahp login returns when its login ended before waiting", async () => {
  const { host, logins } = setup();
  host.hasUI = false;
  host.onOpen = () => void logins.command(`logout ${ID}`);
  const finished = await Promise.race([
    logins.command(`login ${ID}`).then(() => true),
    Bun.sleep(3000).then(() => false),
  ]);
  expect(finished).toBe(true);
});

test("delivery provider marks backend needed instead of running DCR when unauthenticated, and refreshes silently when a refresh_token exists", async () => {
  const { as, host, logins } = setup();
  const provider = await (logins.authProvider as Function)({ backendId: ID, url: `${ISSUER}/ahp` });
  expect(provider).toBeDefined();

  // Unauthenticated delivery triggers UnauthorizedError without registering a client.
  await expect(auth(provider, { serverUrl: `${ISSUER}/ahp`, fetchFn: as.fetchFn })).rejects.toBeInstanceOf(UnauthorizedError);
  expect(logins.needsLogin(ID)).toBe(true);
  expect(as.state.registrations).toBe(0);

  // Sign in interactively.
  const done = logins.command(`login ${ID}`);
  await until(() => host.prompts.length === 1, "paste box");
  host.prompts[0]!(as.consent(host.link()!));
  await done;
  expect(logins.needsLogin(ID)).toBe(false);

  // Now the delivery provider has a refresh_token and refreshes silently!
  const result = await auth(provider, { serverUrl: `${ISSUER}/ahp`, fetchFn: as.fetchFn });
  expect(result).toBe("AUTHORIZED");
  expect(as.state.refreshes).toBe(1);
});

test("client_credentials flow authorizes non-interactively using SecretFile", async () => {
  const { as, host, logins } = setup(["hooks"], {
    oauth: {
      issuer: ISSUER,
      flow: "client_credentials",
      clientId: "cc-client",
      clientSecretRef: "my-secret",
      scopes: ["hooks"],
    },
  });
  await logins.secrets.set("my-secret", "super-secret");
  await logins.command(`status ${ID}`);
  expect(host.notes.at(-1)).toBe(`${ID}: client-credentials`);
  expect((await logins.store.get(ID))?.tokens?.access_token).toStartWith("cc-");
  await logins.close();
});

test("initialization diagnostics are read once each via unseen()", () => {
  const seen = new WeakSet<object>();
  const list = [{ backendId: "a" }, { backendId: "b" }];
  expect(unseen(list, seen)).toEqual([{ backendId: "a" }, { backendId: "b" }]);
  expect(unseen(list, seen)).toEqual([]);
  const again = { backendId: "a" };
  list.push(again);
  list.splice(0, 1);
  expect(unseen(list, seen)).toEqual([again]);
  expect(unseen(list, seen)).toEqual([]);
});
