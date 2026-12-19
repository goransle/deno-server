import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.213.0/testing/asserts.ts";
import {
  clearGarminTokenCache,
  garminFetch,
  getGarminAccessToken,
  parseJwtExpiryMs,
} from "./garmin.ts";

const TOKEN_URL =
  "https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token";
const API_BASE = "https://personal.connectapi.garmin.com";

type CapturedCall = { url: string; init?: RequestInit };

function fakeJwt(exp: number): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = btoa(JSON.stringify({ exp }));
  return `${header}.${payload}.fakesignature`;
}

function futureExp(): number {
  return Math.floor(Date.now() / 1000) + 24 * 60 * 60;
}

async function withMockFetch(
  handler: (call: CapturedCall) => Response | Promise<Response>,
  fn: (calls: CapturedCall[]) => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const calls: CapturedCall[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return Promise.resolve(handler(call));
  }) as unknown as typeof fetch;

  clearGarminTokenCache();
  Deno.env.set("GARMIN_API_KEY", "test-garmin-key");
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
    clearGarminTokenCache();
  }
}

Deno.test("parseJwtExpiryMs: reads exp claim from a JWT", () => {
  const exp = futureExp();
  assertEquals(parseJwtExpiryMs(fakeJwt(exp)), exp * 1000);
});

Deno.test("parseJwtExpiryMs: returns null for malformed tokens", () => {
  assertEquals(parseJwtExpiryMs("not-a-jwt"), null);
  assertEquals(parseJwtExpiryMs("a.b"), null);
  assertEquals(parseJwtExpiryMs("a.!!!.c"), null);
  const noExp = `${btoa("{}")}.${btoa("{}")}.sig`;
  assertEquals(parseJwtExpiryMs(noExp), null);
});

Deno.test("getGarminAccessToken: missing API key throws", async () => {
  await withMockFetch(
    () => new Response("unused"),
    async () => {
      Deno.env.delete("GARMIN_API_KEY");
      await assertRejects(
        () => getGarminAccessToken(),
        Error,
        "Missing GARMIN_API_KEY",
      );
    },
  );
});

Deno.test("getGarminAccessToken: exchanges key for a plain-text token", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    () => new Response(token, { status: 200 }),
    async (calls) => {
      assertEquals(await getGarminAccessToken(), token);
      assertEquals(calls.length, 1);
      assertEquals(calls[0].url, TOKEN_URL);
      assertEquals(calls[0].init?.method, "POST");
      const headers = new Headers(calls[0].init?.headers);
      assertEquals(headers.get("Authorization"), "ApiKey test-garmin-key");
    },
  );
});

Deno.test("getGarminAccessToken: caches the token until near expiry", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    () => new Response(token, { status: 200 }),
    async (calls) => {
      await getGarminAccessToken();
      await getGarminAccessToken();
      assertEquals(calls.length, 1);
    },
  );
});

Deno.test("getGarminAccessToken: re-mints inside the expiry safety margin", async () => {
  const almostExpired = fakeJwt(Math.floor(Date.now() / 1000) + 30);
  await withMockFetch(
    () => new Response(almostExpired, { status: 200 }),
    async (calls) => {
      await getGarminAccessToken();
      await getGarminAccessToken();
      assertEquals(calls.length, 2);
    },
  );
});

Deno.test("getGarminAccessToken: forceRefresh always re-mints", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    () => new Response(token, { status: 200 }),
    async (calls) => {
      await getGarminAccessToken(true);
      await getGarminAccessToken(true);
      assertEquals(calls.length, 2);
    },
  );
});

Deno.test("getGarminAccessToken: token endpoint failure surfaces status", async () => {
  await withMockFetch(
    () => new Response("forbidden", { status: 403, statusText: "Forbidden" }),
    async () => {
      await assertRejects(
        () => getGarminAccessToken(),
        Error,
        "Garmin token request failed: 403 Forbidden",
      );
    },
  );
});

Deno.test("getGarminAccessToken: empty token response throws", async () => {
  await withMockFetch(
    () => new Response("   ", { status: 200 }),
    async () => {
      await assertRejects(
        () => getGarminAccessToken(),
        Error,
        "empty response",
      );
    },
  );
});

Deno.test("garminFetch: sends Bearer token and parses JSON", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    (call) =>
      call.url === TOKEN_URL
        ? new Response(token, { status: 200 })
        : new Response(JSON.stringify({ steps: 1234 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    async (calls) => {
      const result = await garminFetch(
        "/wellness-api/rest/dailies",
        new URLSearchParams({ uploadStartTimeInSeconds: "1760000000" }),
      );
      assertEquals(result, { steps: 1234 });
      assertEquals(calls.length, 2);
      const dataCall = calls[1];
      assertEquals(
        dataCall.url,
        `${API_BASE}/wellness-api/rest/dailies?uploadStartTimeInSeconds=1760000000`,
      );
      const headers = new Headers(dataCall.init?.headers);
      assertEquals(headers.get("Authorization"), `Bearer ${token}`);
    },
  );
});

Deno.test("garminFetch: 401 triggers one re-mint and retry", async () => {
  const oldToken = fakeJwt(futureExp());
  const newToken = fakeJwt(futureExp() + 1000);
  let tokenCalls = 0;
  let dataCalls = 0;
  await withMockFetch(
    (call) => {
      if (call.url === TOKEN_URL) {
        tokenCalls++;
        return new Response(tokenCalls === 1 ? oldToken : newToken, {
          status: 200,
        });
      }
      dataCalls++;
      const headers = new Headers(call.init?.headers);
      if (dataCalls === 1) {
        assertEquals(headers.get("Authorization"), `Bearer ${oldToken}`);
        return new Response("expired", {
          status: 401,
          statusText: "Unauthorized",
        });
      }
      assertEquals(headers.get("Authorization"), `Bearer ${newToken}`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    async (calls) => {
      const result = await garminFetch("/some/endpoint");
      assertEquals(result, { ok: true });
      assertEquals(tokenCalls, 2);
      assertEquals(dataCalls, 2);
      assertEquals(calls.length, 4);
    },
  );
});

Deno.test("garminFetch: upstream failure surfaces as an error", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    (call) =>
      call.url === TOKEN_URL
        ? new Response(token, { status: 200 })
        : new Response("server exploded", {
          status: 500,
          statusText: "Internal Server Error",
        }),
    async () => {
      await assertRejects(
        () => garminFetch("/some/endpoint"),
        Error,
        "Garmin request failed: 500 Internal Server Error",
      );
    },
  );
});

Deno.test("garminFetch: non-JSON responses are returned as text", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    (call) =>
      call.url === TOKEN_URL
        ? new Response(token, { status: 200 })
        : new Response("plain text body", { status: 200 }),
    async () => {
      assertEquals(await garminFetch("/some/endpoint"), "plain text body");
    },
  );
});

Deno.test("garminFetch: missing API key surfaces before any request", async () => {
  await withMockFetch(
    () => new Response("unused"),
    async (calls) => {
      Deno.env.delete("GARMIN_API_KEY");
      await assertRejects(
        () => garminFetch("/some/endpoint"),
        Error,
        "Missing GARMIN_API_KEY",
      );
      assertEquals(calls.length, 0);
    },
  );
});

Deno.test("error messages include upstream response bodies", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    (call) =>
      call.url === TOKEN_URL
        ? new Response(token, { status: 200 })
        : new Response("detail: bad date range", {
          status: 400,
          statusText: "Bad Request",
        }),
    async () => {
      const error = await assertRejects(
        () => garminFetch("/some/endpoint"),
        Error,
      );
      assertStringIncludes(error.message, "detail: bad date range");
    },
  );
});
