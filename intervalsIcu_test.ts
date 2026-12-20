import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.213.0/testing/asserts.ts";
import {
  getActivities,
  getActivity,
  getAthlete,
  getWellness,
} from "./intervalsIcu.ts";

type CapturedCall = { url: string; init?: RequestInit };

async function withMockFetch(
  handler: (call: CapturedCall) => Response | Promise<Response>,
  fn: (calls: CapturedCall[]) => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const originalApiKey = Deno.env.get("INTERVALS_API_KEY");
  const calls: CapturedCall[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return Promise.resolve(handler(call));
  }) as unknown as typeof fetch;

  Deno.env.set("INTERVALS_API_KEY", "test-icu-key");
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) {
      Deno.env.delete("INTERVALS_API_KEY");
    } else {
      Deno.env.set("INTERVALS_API_KEY", originalApiKey);
    }
  }
}

Deno.test("getAthlete: sends basic auth and parses JSON", async () => {
  await withMockFetch(
    () =>
      new Response(JSON.stringify({ name: "Test Athlete" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    async (calls) => {
      assertEquals(await getAthlete(), { name: "Test Athlete" });
      assertEquals(calls.length, 1);
      const url = new URL(calls[0].url);
      assertEquals(url.pathname, "/api/v1/athlete/me");
      const headers = new Headers(calls[0].init?.headers);
      assertEquals(
        headers.get("Authorization"),
        `Basic ${btoa("API_KEY:test-icu-key")}`,
      );
    },
  );
});

Deno.test("getActivities: defaults oldest to 30 days ago", async () => {
  await withMockFetch(
    () => new Response("[]", { status: 200 }),
    async (calls) => {
      assertEquals(await getActivities(), []);
      const url = new URL(calls[0].url);
      assertEquals(url.pathname, "/api/v1/athlete/me/activities");
      const expected = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
        .toISOString().slice(0, 10);
      assertEquals(url.searchParams.get("oldest"), expected);
      assertEquals(url.searchParams.get("newest"), null);
    },
  );
});

Deno.test("getActivities: passes an explicit range and fields", async () => {
  await withMockFetch(
    () => new Response("[]", { status: 200 }),
    async (calls) => {
      await getActivities({
        oldest: "2026-12-01",
        newest: "2026-12-19",
        fields: "id,name",
      });
      const url = new URL(calls[0].url);
      assertEquals(url.searchParams.get("oldest"), "2026-12-01");
      assertEquals(url.searchParams.get("newest"), "2026-12-19");
      assertEquals(url.searchParams.get("fields"), "id,name");
    },
  );
});

Deno.test("getActivity: fetches numeric ids and rejects invalid ids", async () => {
  await withMockFetch(
    () => new Response('{"id":123}', { status: 200 }),
    async (calls) => {
      assertEquals(await getActivity("123"), { id: 123 });
      await assertRejects(
        () => getActivity("../123"),
        Error,
        "numeric activity id",
      );
      assertEquals(calls.length, 1);
      assertEquals(new URL(calls[0].url).pathname, "/api/v1/activity/123");
    },
  );
});

Deno.test("getWellness: passes an optional date range", async () => {
  await withMockFetch(
    () => new Response("[]", { status: 200 }),
    async (calls) => {
      await getWellness({ oldest: "2026-12-01", newest: "2026-12-19" });
      const url = new URL(calls[0].url);
      assertEquals(url.pathname, "/api/v1/athlete/me/wellness");
      assertEquals(url.searchParams.get("oldest"), "2026-12-01");
      assertEquals(url.searchParams.get("newest"), "2026-12-19");
    },
  );
});

Deno.test("getAthlete: missing API key throws before any request", async () => {
  await withMockFetch(
    () => new Response("unused"),
    async (calls) => {
      Deno.env.delete("INTERVALS_API_KEY");
      await assertRejects(
        () => getAthlete(),
        Error,
        "Missing INTERVALS_API_KEY",
      );
      assertEquals(calls.length, 0);
    },
  );
});

Deno.test("getAthlete: upstream failures include response details", async () => {
  await withMockFetch(
    () =>
      new Response("broken", {
        status: 500,
        statusText: "Internal Server Error",
      }),
    async () => {
      const error = await assertRejects(() => getAthlete(), Error);
      assertStringIncludes(
        error.message,
        "intervals.icu request failed: 500 Internal Server Error: broken",
      );
    },
  );
});
