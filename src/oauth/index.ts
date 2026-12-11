// OAuth for the backends in hooks.json: MCP-aligned OAuthClientProvider backed
// by a 0600 JSON file, with an ephemeral loopback callback server for browser
// sign-in and /ahp status | login | logout commands.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { AuthContext, AuthProviderResolver } from "agenthooksprotocol/client";
import {
  auth,
  OAuthError,
  UnauthorizedError,
  type FetchLike,
  type OAuthClientInformation,
  type OAuthClientInformationFull,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthTokens,
} from "agenthooksprotocol/oauth";
import { receive, type Receiver } from "./callback.js";
import { backendAuth, type BackendAuth } from "./settings.js";
import { AuthStore, SecretFile } from "./store.js";

const SOFTWARE_ID = "@agenthooksprotocol/adapter-pi";

/** What the logins need from pi. Every call reads the latest session context. */
export interface LoginHost {
  readonly hasUI: boolean;
  notify(text: string, level?: "info" | "warning" | "error"): void;
  /** Lines shown above the editor; undefined clears them. */
  widget(lines: string[] | undefined): void;
  /** A text box; resolves undefined when dismissed or `signal` aborts. */
  input(title: string, placeholder: string, signal: AbortSignal): Promise<string | undefined>;
  open(url: string): void;
  log(text: string): void;
}

/** Optional overrides for testing. */
export interface LoginOptions {
  fetch?: FetchLike;
}

/** An in-progress interactive login and its ephemeral loopback listener. */
interface ActiveLogin {
  readonly serverUrl: string;
  readonly authorizationUrl: string;
  readonly state: string;
  readonly expiresAt: number;
  readonly requiredScope: string | undefined;
  readonly initialAccessToken: string | undefined;
  readonly provider: PiOAuthClientProvider;
  readonly receiver: Receiver;
  expiry?: ReturnType<typeof setTimeout>;
  waiters: (() => void)[];
  ended?: boolean;
}

function bindingScopes(binding: Record<string, unknown> | undefined): string[] {
  return binding?.type === "oauth" && Array.isArray(binding.scopes) ? (binding.scopes as string[]) : [];
}

function configuredScopes(backend: BackendAuth): string | undefined {
  const scopes = backend.settings.scopes ?? bindingScopes(backend.preset);
  return scopes.length ? scopes.join(" ") : undefined;
}

function mergeScopes(a: string | undefined, b: string | undefined): string | undefined {
  const all = [...new Set([...(a?.split(/\s+/) ?? []), ...(b?.split(/\s+/) ?? [])].filter(Boolean))];
  return all.length ? all.join(" ") : undefined;
}

function coversScopes(have: string | undefined, need: string | undefined): boolean {
  if (!need) return true;
  if (!have) return false;
  const set = new Set(have.split(/\s+/).filter(Boolean));
  return need.split(/\s+/).filter(Boolean).every((s) => set.has(s));
}

function onRedirect(value: string, redirectUri: string): boolean {
  try {
    const actual = new URL(value);
    const expected = new URL(redirectUri);
    return actual.origin === expected.origin && actual.pathname === expected.pathname;
  } catch {
    return false;
  }
}

function describeError(error: unknown): string {
  if (error instanceof OAuthError) return error.errorDescription ? `${error.errorCode}: ${error.errorDescription}` : error.errorCode;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * File-backed `OAuthClientProvider` for one backend.
 *
 * Used in two modes:
 * - Interactive login (`redirectUrl` set): handles DCR/CIMD, PKCE S256 redirect
 *   capture, and authorization code exchange.
 * - Background delivery (`redirectUrl` unset): serves stored tokens, silently
 *   refreshes or runs `client_credentials`, and signals `onLoginNeeded` instead
 *   of opening a browser or registering a client without a loopback port.
 */
export class PiOAuthClientProvider implements OAuthClientProvider {
  readonly redirectUrl: string | undefined;
  readonly clientMetadata: OAuthClientMetadata;
  readonly clientMetadataUrl: string | undefined;
  pendingState: string | undefined;
  authorizationUrl: URL | undefined;
  #registeredClient: OAuthClientInformationFull | undefined;
  #codeVerifier: string | undefined;
  readonly #backend: BackendAuth;
  readonly #store: AuthStore;
  readonly #secrets: SecretFile;
  readonly #interactive: boolean;
  readonly #onLoginNeeded: ((scope?: string) => void) | undefined;

  constructor(options: {
    backend: BackendAuth;
    store: AuthStore;
    secrets: SecretFile;
    redirectUrl?: string;
    scope?: string;
    onLoginNeeded?: (scope?: string) => void;
  }) {
    this.#backend = options.backend;
    this.#store = options.store;
    this.#secrets = options.secrets;
    this.#interactive = options.redirectUrl !== undefined;
    this.#onLoginNeeded = options.onLoginNeeded;

    const flow = this.#flow();
    // Delivery mode uses a placeholder redirectUrl only so auth() can reach
    // redirectToAuthorization() if a refresh fails or step-up scope is needed.
    this.redirectUrl = flow === "client_credentials"
      ? undefined
      : (options.redirectUrl ?? "http://127.0.0.1/callback");
    this.clientMetadataUrl = options.backend.settings.clientMetadataDocument?.url;

    const scope = options.scope ?? configuredScopes(options.backend);
    this.clientMetadata = flow === "client_credentials"
      ? {
          grant_types: ["client_credentials"],
          client_name: options.backend.settings.registration?.clientName ?? "pi (Agent Hooks Protocol)",
          software_id: SOFTWARE_ID,
          ...(scope ? { scope } : {}),
        }
      : {
          redirect_uris: this.redirectUrl ? [this.redirectUrl] : [],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          application_type: "native",
          client_name: options.backend.settings.registration?.clientName ?? "pi (Agent Hooks Protocol)",
          software_id: SOFTWARE_ID,
          ...(scope ? { scope } : {}),
        };
  }

  #flow(): "authorization_code_pkce" | "client_credentials" {
    return this.#backend.settings.flow
      ?? (this.#backend.preset?.flow as "authorization_code_pkce" | "client_credentials" | undefined)
      ?? "authorization_code_pkce";
  }

  async #preRegisteredClient(): Promise<OAuthClientInformation | undefined> {
    const { settings, preset } = this.#backend;
    const clientId = settings.clientId ?? (preset?.clientId as string | undefined);
    if (!clientId) return undefined;
    const secretRef = settings.clientSecretRef ?? (preset?.clientSecretRef as string | undefined);
    if (!secretRef) return { client_id: clientId };
    const clientSecret = await this.#secrets.get(secretRef);
    if (clientSecret === undefined) {
      throw new OAuthError("invalid_client", `Secret reference "${secretRef}" not found in ahp-secrets.json`);
    }
    return { client_id: clientId, client_secret: clientSecret };
  }

  state(): string {
    this.pendingState = randomBytes(16).toString("hex");
    return this.pendingState;
  }

  async clientInformation(): Promise<OAuthClientInformation | undefined> {
    const preRegistered = await this.#preRegisteredClient();
    const saved = await this.#store.get(this.#backend.id);

    if (!this.#interactive && this.#flow() !== "client_credentials") {
      // Background delivery: only proceed into auth() if we have a refresh_token
      // to refresh silently; otherwise signal that interactive login is needed
      // before DCR or redirect can run.
      if (!saved?.tokens?.refresh_token) {
        this.#onLoginNeeded?.();
        throw new UnauthorizedError("Sign-in required");
      }
      return preRegistered ?? saved.clientInformation;
    }

    if (preRegistered) return preRegistered;
    if (this.#registeredClient) return this.#registeredClient;

    const stored = saved?.clientInformation;
    if (!stored) return undefined;
    // Dynamic clients are bound to the ephemeral loopback redirect_uri they were
    // registered with; if this login uses a different port, register a fresh one.
    if (
      this.#interactive &&
      this.redirectUrl &&
      Array.isArray(stored.redirect_uris) &&
      !stored.redirect_uris.map(String).includes(this.redirectUrl)
    ) {
      return undefined;
    }
    return stored;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationFull): Promise<void> {
    this.#registeredClient = clientInformation;
    await this.#store.setClientInformation(this.#backend.id, clientInformation);
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.#store.get(this.#backend.id))?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.#store.setTokens(this.#backend.id, tokens);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    if (!this.#interactive) {
      const scope = authorizationUrl.searchParams.get("scope") ?? undefined;
      this.#onLoginNeeded?.(scope);
      throw new UnauthorizedError("Sign-in required");
    }
    this.authorizationUrl = authorizationUrl;
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#codeVerifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.#codeVerifier) throw new Error("No PKCE code verifier saved");
    return this.#codeVerifier;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier"): Promise<void> {
    if (scope === "all") {
      this.#registeredClient = undefined;
      this.#codeVerifier = undefined;
      await this.#store.clear(this.#backend.id);
    } else if (scope === "tokens") {
      await this.#store.setTokens(this.#backend.id, undefined);
    } else if (scope === "client") {
      this.#registeredClient = undefined;
      await this.#store.setClientInformation(this.#backend.id, undefined);
    } else if (scope === "verifier") {
      this.#codeVerifier = undefined;
    }
  }

  prepareTokenRequest(scope?: string): URLSearchParams | undefined {
    if (this.#flow() !== "client_credentials") return undefined;
    const params = new URLSearchParams({ grant_type: "client_credentials" });
    const effective = scope ?? configuredScopes(this.#backend);
    if (effective) params.set("scope", effective);
    return params;
  }
}

export class Logins {
  readonly store: AuthStore;
  readonly secrets: SecretFile;
  readonly authProvider: AuthProviderResolver;
  readonly problems: string[] = [];
  readonly #backends = new Map<string, BackendAuth>();
  readonly #deliveryProviders = new Map<string, PiOAuthClientProvider>();
  readonly #needed = new Map<string, string | undefined>();
  readonly #active = new Map<string, ActiveLogin>();
  readonly #ensuring = new Map<string, Promise<"ready" | ActiveLogin | string>>();
  readonly #told = new Set<string>();
  readonly #fetch: FetchLike | undefined;

  constructor(
    readonly host: LoginHost,
    agentDir: string,
    backends: readonly Record<string, unknown>[],
    options: LoginOptions = {},
  ) {
    this.store = new AuthStore(join(agentDir, "ahp-auth.json"));
    this.secrets = new SecretFile(join(agentDir, "ahp-secrets.json"));
    this.#fetch = options.fetch;

    for (const raw of backends) {
      const { auth: backend, problems } = backendAuth(raw);
      this.problems.push(...problems);
      this.#backends.set(backend.id, backend);
      if (backend.endpoints.length && !backend.headerAuthorization && backend.preset?.type !== "bearer") {
        this.#deliveryProviders.set(
          backend.id,
          new PiOAuthClientProvider({
            backend,
            store: this.store,
            secrets: this.secrets,
            onLoginNeeded: (scope) => this.markNeeded(backend.id, scope),
          }),
        );
      }
    }

    this.authProvider = (context: AuthContext) => {
      if (!context.backendId) return undefined;
      return this.#deliveryProviders.get(context.backendId);
    };
  }

  ids(): string[] {
    return [...this.#backends.keys()];
  }

  needsLogin(backendId: string): boolean {
    return this.#needed.has(backendId);
  }

  /** Record that a backend needs interactive sign-in (optionally with step-up scopes). */
  markNeeded(backendId: string, scope?: string): void {
    if (!this.#backends.has(backendId)) return;
    if (!this.#needed.has(backendId)) this.#told.delete(backendId);
    this.#needed.set(backendId, mergeScopes(this.#needed.get(backendId), scope));
  }

  /** A turn starts: prepare logins for backends that needed one, and drop active
   * links if another pi process already completed the sign-in. */
  turnStart(): void {
    for (const id of new Set([...this.#needed.keys(), ...this.#active.keys()])) {
      if (!this.host.hasUI) {
        if (!this.#told.has(id)) {
          this.host.notify(`Agent Hooks Protocol: ${id} needs a sign-in; run /ahp login ${id} in an interactive pi.`, "warning");
          this.#told.add(id);
        }
        continue;
      }
      const backend = this.#backends.get(id);
      if (!backend) continue;
      void this.#ensure(backend).then((result) => {
        if (typeof result === "string" && result !== "ready") {
          this.host.log(`${id}: sign-in not prepared: ${result}`);
        }
      });
    }
  }

  /** Signed in ("ready"), active interactive login, or an error description. */
  #ensure(backend: BackendAuth): Promise<"ready" | ActiveLogin | string> {
    const running = this.#ensuring.get(backend.id);
    if (running) return running;
    const work = (async () => {
      const active = this.#active.get(backend.id);
      const neededScope = this.#needed.get(backend.id);
      if (active) {
        const saved = await this.store.get(backend.id);
        const signedInElsewhere =
          Boolean(saved?.tokens?.access_token) &&
          saved!.tokens!.access_token !== active.initialAccessToken &&
          coversScopes(saved!.tokens!.scope, neededScope);
        if (signedInElsewhere) {
          this.#done(backend.id);
          return "ready";
        }
        const coversNeeded = coversScopes(active.requiredScope, neededScope);
        if (coversNeeded && active.expiresAt > Date.now() && this.#active.get(backend.id) === active) {
          return active;
        }
        this.#end(backend.id, active);
      }
      return this.#prepare(backend);
    })().finally(() => this.#ensuring.delete(backend.id));
    this.#ensuring.set(backend.id, work);
    return work;
  }

  async #prepare(backend: BackendAuth): Promise<"ready" | ActiveLogin | string> {
    const endpoint = backend.endpoints[0];
    if (!endpoint) return "local process, no sign-in";

    const neededScope = this.#needed.get(backend.id);
    const saved = await this.store.get(backend.id);
    // Already have a token and no unfulfilled step-up scope.
    if (saved?.tokens?.access_token && !neededScope) {
      this.#done(backend.id);
      return "ready";
    }

    const scope = mergeScopes(configuredScopes(backend), neededScope);
    const flow = backend.settings.flow ?? (backend.preset?.flow as string | undefined) ?? "authorization_code_pkce";

    if (flow === "client_credentials") {
      try {
        const provider = new PiOAuthClientProvider({ backend, store: this.store, secrets: this.secrets, scope });
        await auth(provider, { serverUrl: endpoint.url, scope, fetchFn: this.#fetch });
        this.#done(backend.id);
        return "ready";
      } catch (error) {
        return describeError(error);
      }
    }

    let receiver: Receiver | undefined;
    try {
      receiver = await receive((callback) => this.#complete(backend, callback));
      const provider = new PiOAuthClientProvider({
        backend,
        store: this.store,
        secrets: this.secrets,
        redirectUrl: receiver.redirectUri,
        scope,
      });
      const result = await auth(provider, { serverUrl: endpoint.url, scope, fetchFn: this.#fetch });
      if (result === "AUTHORIZED") {
        receiver.close();
        this.#done(backend.id);
        return "ready";
      }
      if (!provider.authorizationUrl || !provider.pendingState) {
        receiver.close();
        return "authorization redirect was not produced";
      }
      receiver.state = provider.pendingState;
      const expiresAt = Date.now() + backend.settings.loginLifetimeMs;
      const active: ActiveLogin = {
        serverUrl: endpoint.url,
        authorizationUrl: provider.authorizationUrl.href,
        state: provider.pendingState,
        expiresAt,
        requiredScope: neededScope,
        initialAccessToken: saved?.tokens?.access_token,
        provider,
        receiver,
        waiters: [],
      };
      active.expiry = setTimeout(() => this.#end(backend.id, active), backend.settings.loginLifetimeMs);
      active.expiry.unref();
      this.#active.set(backend.id, active);
      this.#render();
      this.host.notify(`Sign in to ${backend.id}: ${active.authorizationUrl}`);
      return active;
    } catch (error) {
      receiver?.close();
      return describeError(error);
    }
  }

  async #complete(backend: BackendAuth, callback: string): Promise<{ ok: boolean; message: string }> {
    const active = this.#active.get(backend.id);
    if (!active || active.ended) {
      return { ok: false, message: `No active sign-in for ${backend.id}. Run /ahp login ${backend.id} in pi.` };
    }
    let parsed: URL;
    try {
      parsed = new URL(callback);
    } catch {
      return { ok: false, message: "Invalid callback URL." };
    }
    const state = parsed.searchParams.get("state");
    if (state !== active.state) {
      this.host.notify(`That address is from another sign-in to ${backend.id}; this one is still waiting.`, "warning");
      return { ok: false, message: `This address is from another sign-in to ${backend.id}. The current sign-in is still waiting in pi.` };
    }
    const oauthError = parsed.searchParams.get("error");
    if (oauthError) {
      const desc = parsed.searchParams.get("error_description");
      const detail = desc ? `${oauthError}: ${desc}` : oauthError;
      this.#end(backend.id, active);
      this.host.notify(`Sign-in to ${backend.id} failed: ${detail}.`, "warning");
      return { ok: false, message: `Sign-in to ${backend.id} failed (${detail}). Run /ahp login ${backend.id} in pi to try again.` };
    }
    const code = parsed.searchParams.get("code");
    if (!code) {
      active.receiver.state = active.state;
      this.host.notify(`Sign-in to ${backend.id} callback was missing an authorization code. Its link still works.`, "warning");
      return { ok: false, message: `Missing authorization code for ${backend.id}. The sign-in is still waiting in pi.` };
    }
    try {
      await auth(active.provider, {
        serverUrl: active.serverUrl,
        authorizationCode: code,
        fetchFn: this.#fetch,
      });
      this.#done(backend.id);
      this.host.notify(`Signed in to ${backend.id}.`);
      return { ok: true, message: `Signed in to ${backend.id}. You can close this tab.` };
    } catch (error) {
      const detail = describeError(error);
      this.#end(backend.id, active);
      this.host.notify(`Sign-in to ${backend.id} failed: ${detail}.`, "warning");
      return { ok: false, message: `Sign-in to ${backend.id} failed (${detail}). Run /ahp login ${backend.id} in pi to try again.` };
    }
  }

  #end(id: string, active: ActiveLogin): void {
    if (this.#active.get(id) !== active) return;
    this.#active.delete(id);
    this.#stop(active);
    this.#render();
  }

  #stop(active: ActiveLogin): void {
    active.ended = true;
    clearTimeout(active.expiry);
    active.receiver.close();
    for (const settle of active.waiters.splice(0)) settle();
  }

  #done(id: string): void {
    this.#needed.delete(id);
    this.#told.delete(id);
    const active = this.#active.get(id);
    if (!active) return;
    this.#active.delete(id);
    this.#stop(active);
    this.#render();
  }

  #render(): void {
    const lines = [...this.#active].map(([id, active]) => `Sign in to ${id}: ${active.authorizationUrl}`);
    try {
      this.host.widget(lines.length ? lines : undefined);
    } catch {
      // Session replaced.
    }
  }

  async #relevant(backend: BackendAuth): Promise<boolean> {
    if (!backend.endpoints.length || backend.headerAuthorization || backend.preset?.type === "bearer") return false;
    if (backend.preset?.type === "oauth" || backend.configured || this.#needed.has(backend.id) || this.#active.has(backend.id)) return true;
    return (await this.store.get(backend.id)) !== undefined;
  }

  /** `/ahp status|login|logout`. */
  async command(args: string): Promise<void> {
    const [verb = "status", target] = args.trim().split(/\s+/).filter(Boolean);
    if (target !== undefined && !this.#backends.has(target)) {
      this.host.notify(`No backend ${target}. Backends: ${this.ids().join(", ") || "none"}.`, "warning");
      return;
    }
    if (verb === "status") return this.#status(target);
    if (verb === "login") return this.#login(target);
    if (verb === "logout" && target) return this.#logout(target);
    this.host.notify("Usage: /ahp status | /ahp login [backend] | /ahp logout <backend>", "warning");
  }

  async #status(target: string | undefined): Promise<void> {
    const lines: string[] = [];
    for (const backend of this.#backends.values()) {
      if (target && backend.id !== target) continue;
      lines.push(`${backend.id}: ${await this.#describe(backend)}`);
    }
    this.host.notify(lines.join("\n") || "No backends.");
  }

  async #describe(backend: BackendAuth): Promise<string> {
    if (!backend.endpoints.length) return "local process, no sign-in";
    if (backend.headerAuthorization) return "Authorization header from hooks.json";
    if (backend.preset?.type === "bearer") return "bearer token from hooks.json";
    if (!(await this.#relevant(backend))) return "no sign-in needed";
    const result = await this.#ensure(backend);
    if (result === "ready") {
      const flow = backend.settings.flow ?? backend.preset?.flow;
      return flow === "client_credentials" ? "client-credentials" : "authorized";
    }
    if (typeof result === "string") return `failing: ${result}`;
    return `needs-login: ${result.authorizationUrl}`;
  }

  async #login(target: string | undefined): Promise<void> {
    const backends = target ? [this.#backends.get(target)!] : [...this.#backends.values()];
    let walked = 0;
    let reported = 0;
    for (const backend of backends) {
      if (!target && !(await this.#relevant(backend))) continue;
      if (!backend.endpoints.length) {
        this.host.notify(`${backend.id} is a local process: it has no sign-in.`, "warning");
        continue;
      }
      const result = await this.#ensure(backend);
      if (result === "ready") {
        if (target) this.host.notify(`${backend.id} is already signed in. /ahp logout ${backend.id} first to sign in as someone else.`);
        continue;
      }
      if (typeof result === "string") {
        this.host.notify(`${backend.id} cannot sign in: ${result}`, "warning");
        reported++;
        continue;
      }
      walked++;
      await this.#signIn(backend, result);
    }
    if (!target && walked === 0 && reported === 0) this.host.notify("No backend needs a sign-in.");
  }

  /** Open the browser and wait for the redirect, or for a pasted one. */
  async #signIn(backend: BackendAuth, active: ActiveLogin): Promise<void> {
    if (active.ended) return;
    this.host.open(active.authorizationUrl);
    const ended = new Promise<{ type: "ended" }>((resolve) => {
      if (active.ended) resolve({ type: "ended" });
      else active.waiters.push(() => resolve({ type: "ended" }));
    });
    // Keep the process alive while waiting for the browser callback (e.g. `pi -p "/ahp login ..."`).
    const hold = setTimeout(() => {}, Math.max(0, active.expiresAt - Date.now()));
    try {
      for (;;) {
        const stop = new AbortController();
        const contenders: Promise<{ type: "ended" } | { type: "pasted"; value: string | undefined }>[] = [ended];
        if (this.host.hasUI) {
          contenders.push(
            this.host
              .input(`Sign in to ${backend.id}`, "If the browser cannot reach pi, paste the address it ended on", stop.signal)
              .then((value) => ({ type: "pasted" as const, value })),
          );
        }
        const first = await Promise.race(contenders);
        stop.abort();
        const value = first.type === "pasted" ? first.value?.trim() : undefined;
        if (!value) return;
        if (!onRedirect(value, active.receiver.redirectUri)) {
          this.host.notify(`That is not where the browser ended. Paste the address that starts with ${active.receiver.redirectUri}.`, "warning");
          continue;
        }
        const result = await this.#complete(backend, value);
        if (result.ok || active.ended) return;
      }
    } finally {
      clearTimeout(hold);
    }
  }

  async #logout(id: string): Promise<void> {
    const active = this.#active.get(id);
    if (active) this.#end(id, active);
    await this.store.clear(id);
    this.#done(id);
    this.host.notify(`Signed out of ${id}.`);
  }

  async close(): Promise<void> {
    for (const [id, active] of [...this.#active]) {
      this.#end(id, active);
    }
  }
}
