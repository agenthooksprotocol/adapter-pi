import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStore, SecretFile } from "../../src/oauth/store.ts";

const root = mkdtempSync(join(tmpdir(), "ahp-pi-store-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("AuthStore persists tokens and client info per backend in a 0600 file", async () => {
  const path = join(root, "auth", "ahp-auth.json");
  const store = new AuthStore(path);

  expect(await store.get("a")).toBeUndefined();
  expect(await store.get("toString")).toBeUndefined();

  await store.setClientInformation("a", { client_id: "cid-1", redirect_uris: ["http://127.0.0.1:9999/callback"] });
  await store.setTokens("a", { access_token: "tok-1", token_type: "Bearer", refresh_token: "rt-1" });
  await store.setTokens("b", { access_token: "tok-b", token_type: "Bearer" });

  expect(statSync(path).mode & 0o777).toBe(0o600);

  // Another instance over the same file sees the persisted entries.
  const other = new AuthStore(path);
  expect(await other.get("a")).toEqual({
    clientInformation: { client_id: "cid-1", redirect_uris: ["http://127.0.0.1:9999/callback"] },
    tokens: { access_token: "tok-1", token_type: "Bearer", refresh_token: "rt-1" },
  });
  expect(await other.get("b")).toEqual({
    tokens: { access_token: "tok-b", token_type: "Bearer" },
  });

  // Clearing tokens leaves client info intact; clear() removes everything for that backend.
  await other.setTokens("a", undefined);
  expect(await store.get("a")).toEqual({
    clientInformation: { client_id: "cid-1", redirect_uris: ["http://127.0.0.1:9999/callback"] },
  });
  await other.clear("a");
  expect(await store.get("a")).toBeUndefined();
  expect(await store.get("b")).toEqual({ tokens: { access_token: "tok-b", token_type: "Bearer" } });
});

test("SecretFile stores secrets in a 0600 file, by reference", async () => {
  const path = join(root, "secrets", "ahp-secrets.json");
  const secrets = new SecretFile(path);

  expect(await secrets.get("a")).toBeUndefined();
  await secrets.set("a", "s3cret");
  await new SecretFile(path).set("b", "other");
  expect(await secrets.get("a")).toBe("s3cret");
  await secrets.delete("a");
  expect(await secrets.get("a")).toBeUndefined();
  expect(await secrets.get("b")).toBe("other");
  expect(await secrets.get("toString")).toBeUndefined();
  expect(statSync(path).mode & 0o777).toBe(0o600);
});
