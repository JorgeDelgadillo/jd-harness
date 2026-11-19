import { describe, expect, it } from "vitest";
import {
  InMemorySecretStore,
  KeychainOAuthProvider,
  LoopbackAuthServer,
  clearOAuthCredentials,
} from "./oauth";

describe("LoopbackAuthServer", () => {
  it("dispatches the callback by state and returns the query parameters", async () => {
    const server = new LoopbackAuthServer({ port: 0, timeoutMs: 2_000 });
    const redirectUrl = await server.start();
    expect(redirectUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const waiting = server.waitFor("state-1");
    const response = await fetch(`${redirectUrl}?code=abc&state=state-1&iss=https%3A%2F%2Fas.test`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");

    const params = await waiting;
    expect(params.get("code")).toBe("abc");
    expect(params.get("iss")).toBe("https://as.test");
    await server.stop();
  });

  it("rejects unknown states and surfaces authorization errors generically", async () => {
    const server = new LoopbackAuthServer({ port: 0, timeoutMs: 2_000 });
    const redirectUrl = await server.start();

    const unknown = await fetch(`${redirectUrl}?code=abc&state=nope`);
    expect(unknown.status).toBe(400);

    const waiting = server.waitFor("state-2");
    const rejected = expect(waiting).rejects.toThrow(/denied or failed/);
    await fetch(`${redirectUrl}?error=access_denied&state=state-2`);
    await rejected;
    await server.stop();
  });

  it("times out a flow nobody completes", async () => {
    const server = new LoopbackAuthServer({ port: 0, timeoutMs: 20 });
    await server.start();
    await expect(server.waitFor("late")).rejects.toThrow(/Timed out/);
    await server.stop();
  });
});

describe("KeychainOAuthProvider", () => {
  const redirectUrl = "http://127.0.0.1:43117/callback";

  function provider(store: InMemorySecretStore, redirects: string[] = []): KeychainOAuthProvider {
    return new KeychainOAuthProvider({
      server: "remote",
      secrets: store,
      redirectUrl,
      onRedirect: (redirect) => {
        redirects.push(redirect.url);
      },
    });
  }

  it("persists tokens and client information, keyed by issuer", async () => {
    const store = new InMemorySecretStore();
    const first = provider(store);
    await first.saveTokens({
      access_token: "tok",
      token_type: "Bearer",
      refresh_token: "refresh",
      issuer: "https://as.test",
    });
    await first.saveClientInformation({ client_id: "client-1", issuer: "https://as.test" });

    const second = provider(store);
    expect(await second.tokens()).toMatchObject({ access_token: "tok" });
    expect(await second.tokens({ issuer: "https://as.test" })).toMatchObject({
      access_token: "tok",
    });
    expect(await second.tokens({ issuer: "https://other.test" })).toBeUndefined();
    expect(await second.clientInformation({ issuer: "https://as.test" })).toMatchObject({
      client_id: "client-1",
    });
    expect(await second.clientInformation({ issuer: "https://other.test" })).toBeUndefined();
  });

  it("stores the PKCE verifier and discovery state, and clears credentials", async () => {
    const store = new InMemorySecretStore();
    const instance = provider(store);
    await instance.saveCodeVerifier("verifier");
    expect(await instance.codeVerifier()).toBe("verifier");
    await instance.saveDiscoveryState({ authorizationServerUrl: "https://as.test" });
    expect(await instance.discoveryState()).toEqual({
      authorizationServerUrl: "https://as.test",
    });
    await instance.saveTokens({ access_token: "tok", token_type: "Bearer" });

    await clearOAuthCredentials(store, "remote");
    expect(await instance.tokens()).toBeUndefined();
    await expect(instance.codeVerifier()).rejects.toThrow(/no OAuth code verifier/);
  });

  it("captures the authorization URL with its state", async () => {
    const redirects: string[] = [];
    const instance = provider(new InMemorySecretStore(), redirects);
    const state = await instance.state();
    await instance.redirectToAuthorization(new URL("https://as.test/authorize?x=1"));
    expect(redirects).toEqual(["https://as.test/authorize?x=1"]);
    expect(instance.lastState).toBe(state);
    expect(instance.pendingAuthorizationUrl).toBe("https://as.test/authorize?x=1");
  });

  it("publishes native-app client metadata", () => {
    const instance = provider(new InMemorySecretStore());
    expect(instance.clientMetadata).toMatchObject({
      client_name: "jd-harness",
      redirect_uris: [redirectUrl],
      application_type: "native",
      token_endpoint_auth_method: "none",
    });
  });
});
