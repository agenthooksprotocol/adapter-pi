// OAuth state shared across pi processes of one user: tokens and registered
// client metadata per backend in one 0600 JSON file (`ahp-auth.json`), and
// referenced secrets in another (`ahp-secrets.json`).
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { OAuthClientInformationFull, OAuthTokens } from "agenthooksprotocol/oauth";

export interface BackendAuthState {
  tokens?: OAuthTokens;
  clientInformation?: OAuthClientInformationFull;
}

type AuthFile = {
  version: 2;
  backends: Record<string, BackendAuthState>;
};

type SecretFileData = {
  version: 1;
  secrets: Record<string, string>;
};

async function readJson<T>(path: string, fallback: () => T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback();
    throw error;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** File-backed OAuth tokens and client metadata, keyed by backend ID. */
export class AuthStore {
  #pending: Promise<unknown> = Promise.resolve();

  constructor(readonly path: string) {}

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#pending.then(work, work);
    this.#pending = next.catch(() => {});
    return next;
  }

  async #read(): Promise<AuthFile> {
    const data = await readJson<Partial<AuthFile>>(this.path, () => ({ version: 2, backends: {} }));
    return {
      version: 2,
      backends: data.version === 2 && data.backends && typeof data.backends === "object" ? data.backends : {},
    };
  }

  async get(backendId: string): Promise<BackendAuthState | undefined> {
    const { backends } = await this.#read();
    return Object.hasOwn(backends, backendId) ? backends[backendId] : undefined;
  }

  setTokens(backendId: string, tokens: OAuthTokens | undefined): Promise<void> {
    return this.#enqueue(async () => {
      const file = await this.#read();
      const entry = Object.hasOwn(file.backends, backendId) ? { ...file.backends[backendId] } : {};
      if (tokens === undefined) delete entry.tokens;
      else entry.tokens = tokens;
      if (!entry.tokens && !entry.clientInformation) delete file.backends[backendId];
      else file.backends[backendId] = entry;
      await writeJsonAtomic(this.path, file);
    });
  }

  setClientInformation(backendId: string, clientInformation: OAuthClientInformationFull | undefined): Promise<void> {
    return this.#enqueue(async () => {
      const file = await this.#read();
      const entry = Object.hasOwn(file.backends, backendId) ? { ...file.backends[backendId] } : {};
      if (clientInformation === undefined) delete entry.clientInformation;
      else entry.clientInformation = clientInformation;
      if (!entry.tokens && !entry.clientInformation) delete file.backends[backendId];
      else file.backends[backendId] = entry;
      await writeJsonAtomic(this.path, file);
    });
  }

  clear(backendId: string): Promise<void> {
    return this.#enqueue(async () => {
      const file = await this.#read();
      if (!Object.hasOwn(file.backends, backendId)) return;
      delete file.backends[backendId];
      await writeJsonAtomic(this.path, file);
    });
  }
}

/** Referenced secrets in a 0600 JSON file (`ahp-secrets.json`). */
export class SecretFile {
  #pending: Promise<unknown> = Promise.resolve();

  constructor(readonly path: string) {}

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#pending.then(work, work);
    this.#pending = next.catch(() => {});
    return next;
  }

  async #read(): Promise<SecretFileData> {
    const data = await readJson<Partial<SecretFileData>>(this.path, () => ({ version: 1, secrets: {} }));
    return {
      version: 1,
      secrets: data.secrets && typeof data.secrets === "object" ? data.secrets : {},
    };
  }

  async get(reference: string): Promise<string | undefined> {
    const { secrets } = await this.#read();
    return Object.hasOwn(secrets, reference) ? secrets[reference] : undefined;
  }

  set(reference: string, secret: string): Promise<void> {
    return this.#enqueue(async () => {
      const file = await this.#read();
      file.secrets[reference] = secret;
      await writeJsonAtomic(this.path, file);
    });
  }

  delete(reference: string): Promise<void> {
    return this.#enqueue(async () => {
      const file = await this.#read();
      if (!Object.hasOwn(file.secrets, reference)) return;
      delete file.secrets[reference];
      await writeJsonAtomic(this.path, file);
    });
  }
}
