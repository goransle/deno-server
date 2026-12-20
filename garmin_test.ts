import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.213.0/testing/asserts.ts";
import {
  clearGarminTokenCache,
  garminFetch,
  garminToday,
  getDailySteps,
  getGarminAccessToken,
  parseJwtExpiryMs,
  todayInTimeZone,
} from "./garmin.ts";
import { callTool } from "./mcp.ts";
import { registerGarminRoutes } from "./routes/garmin.ts";
import { getRoute } from "./router.ts";

registerGarminRoutes();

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
        "/usersummary-service/v2/dailysummaries",
        new URLSearchParams({ startDate: "2026-12-01", endDate: "2026-12-19" }),
      );
      assertEquals(result, { steps: 1234 });
      assertEquals(calls.length, 2);
      const dataCall = calls[1];
      assertEquals(
        dataCall.url,
        `${API_BASE}/usersummary-service/v2/dailysummaries?startDate=2026-12-01&endDate=2026-12-19`,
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

Deno.test("getDailySteps: calls the steps endpoint and returns the array", async () => {
  const token = fakeJwt(futureExp());
  const payload = [
    {
      calendarDate: "2026-12-19",
      totalSteps: 1234,
      totalDistance: 900,
      stepGoal: 10000,
    },
  ];
  await withMockFetch(
    (call) =>
      call.url === TOKEN_URL
        ? new Response(token, { status: 200 })
        : new Response(JSON.stringify(payload), { status: 200 }),
    async (calls) => {
      assertEquals(await getDailySteps("2026-12-19", "2026-12-19"), payload);
      assertEquals(
        calls[1].url,
        `${API_BASE}/usersummary-service/stats/steps/daily/2026-12-19/2026-12-19`,
      );
    },
  );
});

Deno.test("getDailySteps: non-array payload throws", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    (call) =>
      call.url === TOKEN_URL
        ? new Response(token, { status: 200 })
        : new Response(JSON.stringify({ unexpected: true }), { status: 200 }),
    async () => {
      await assertRejects(
        () => getDailySteps("2026-12-19", "2026-12-19"),
        Error,
        "expected an array",
      );
    },
  );
});

Deno.test("todayInTimeZone: resolves the calendar date in the given zone", () => {
  const now = new Date("2026-12-19T23:30:00Z");
  assertEquals(todayInTimeZone("UTC", now), "2026-12-19");
  assertEquals(todayInTimeZone("Europe/Oslo", now), "2026-12-20");
});

function stepsRequest(url: string): Request {
  return new Request(url);
}

function stepsHandler(payload: unknown, status = 200) {
  const token = fakeJwt(futureExp());
  return (call: CapturedCall): Response =>
    call.url === TOKEN_URL
      ? new Response(token, { status: 200 })
      : new Response(JSON.stringify(payload), { status });
}

Deno.test("GET /garmin/steps: allows unauthenticated requests", async () => {
  await withMockFetch(
    stepsHandler([{ calendarDate: "2026-12-19", totalSteps: 7 }]),
    async () => {
      const res = await getRoute(
        stepsRequest("http://localhost:8000/garmin/steps?date=2026-12-19"),
      );
      assertEquals(res.status, 200);
      assertEquals(await res.json(), { date: "2026-12-19", steps: 7 });
    },
  );
});

Deno.test("GET /garmin/steps: invalid date returns 400", async () => {
  await withMockFetch(stepsHandler([]), async (calls) => {
    for (const date of ["not-a-date", "2026-13-01", "2026-02-30"]) {
      const res = await getRoute(
        stepsRequest(`http://localhost:8000/garmin/steps?date=${date}`),
      );
      assertEquals(res.status, 400);
    }
    assertEquals(calls.length, 0);
  });
});

Deno.test("GET /garmin/steps: returns the step count for a date", async () => {
  await withMockFetch(
    stepsHandler([
      {
        calendarDate: "2026-12-19",
        totalSteps: 1234,
        totalDistance: 900,
        stepGoal: 10000,
      },
    ]),
    async (calls) => {
      const res = await getRoute(
        stepsRequest("http://localhost:8000/garmin/steps?date=2026-12-19"),
      );
      assertEquals(res.status, 200);
      assertEquals(await res.json(), { date: "2026-12-19", steps: 1234 });
      assertEquals(
        calls[1].url,
        `${API_BASE}/usersummary-service/stats/steps/daily/2026-12-19/2026-12-19`,
      );
    },
  );
});

Deno.test("GET /garmin/steps: defaults to today in Europe/Oslo", async () => {
  const today = todayInTimeZone("Europe/Oslo");
  await withMockFetch(
    stepsHandler([{ calendarDate: today, totalSteps: 42 }]),
    async (calls) => {
      const res = await getRoute(
        stepsRequest("http://localhost:8000/garmin/steps"),
      );
      assertEquals(res.status, 200);
      assertEquals(await res.json(), { date: today, steps: 42 });
      assertStringIncludes(calls[1].url, `/steps/daily/${today}/${today}`);
    },
  );
});

Deno.test("GET /garmin/steps: no data for the date returns 404", async () => {
  await withMockFetch(stepsHandler([]), async () => {
    const res = await getRoute(
      stepsRequest("http://localhost:8000/garmin/steps?date=2026-12-19"),
    );
    assertEquals(res.status, 404);
    assertEquals(await res.json(), { error: "No steps data for 2026-12-19" });
  });
});

Deno.test("GET /garmin/steps: upstream failure returns 502", async () => {
  await withMockFetch(stepsHandler({ detail: "broken" }, 500), async () => {
    const res = await getRoute(
      stepsRequest("http://localhost:8000/garmin/steps?date=2026-12-19"),
    );
    assertEquals(res.status, 502);
    const body = await res.json();
    assertStringIncludes(body.error, "Garmin request failed: 500");
  });
});

Deno.test("GET /garmin/steps: entry without totalSteps returns 502", async () => {
  await withMockFetch(
    stepsHandler([{ calendarDate: "2026-12-19" }]),
    async () => {
      const res = await getRoute(
        stepsRequest("http://localhost:8000/garmin/steps?date=2026-12-19"),
      );
      assertEquals(res.status, 502);
      const body = await res.json();
      assertStringIncludes(body.error, "missing totalSteps");
    },
  );
});

Deno.test("GET /garmin/steps: response uses the entry's actual calendarDate", async () => {
  await withMockFetch(
    stepsHandler([{ calendarDate: "2026-12-18", totalSteps: 99 }]),
    async () => {
      const res = await getRoute(
        stepsRequest("http://localhost:8000/garmin/steps?date=2026-12-19"),
      );
      assertEquals(res.status, 200);
      assertEquals(await res.json(), { date: "2026-12-18", steps: 99 });
    },
  );
});

Deno.test("getDailySteps: invalid dates are rejected before any request", async () => {
  await withMockFetch(stepsHandler([]), async (calls) => {
    await assertRejects(
      () => getDailySteps("19-12-2026", "2026-12-19"),
      Error,
      'Invalid date "19-12-2026"',
    );
    await assertRejects(
      () => getDailySteps("2026-12-19", "2026-12-19/../../other"),
      Error,
      "Invalid date",
    );
    assertEquals(calls.length, 0);
  });
});

Deno.test("getGarminAccessToken: concurrent calls share one token request", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    async (call) => {
      if (call.url === TOKEN_URL) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return new Response(token, { status: 200 });
      }
      return new Response("{}", { status: 200 });
    },
    async (calls) => {
      const [first, second, third] = await Promise.all([
        getGarminAccessToken(),
        getGarminAccessToken(),
        getGarminAccessToken(),
      ]);
      assertEquals(first, token);
      assertEquals(second, token);
      assertEquals(third, token);
      assertEquals(calls.length, 1);
    },
  );
});

Deno.test("garminFetch: 204 no content returns null", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    (call) =>
      call.url === TOKEN_URL
        ? new Response(token, { status: 200 })
        : new Response(null, { status: 204 }),
    async () => {
      assertEquals(
        await garminFetch("/hrv-service/hrv/daily/2026-12-01/2026-12-19"),
        null,
      );
    },
  );
});

Deno.test("garmin_get_activities: defaults to last 30 days and limit 20", async () => {
  await withMockFetch(stepsHandler([]), async (calls) => {
    const result = await callTool("garmin_get_activities", {});
    assertEquals(result.ok, true);
    const url = new URL(calls[1].url);
    assertEquals(
      url.pathname,
      "/activitylist-service/activities/search/activities",
    );
    assertEquals(url.searchParams.get("start"), "0");
    assertEquals(url.searchParams.get("limit"), "20");
    const expected = todayInTimeZone(
      "Europe/Oslo",
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    );
    assertEquals(url.searchParams.get("startDate"), expected);
    assertEquals(url.searchParams.get("endDate"), null);
  });
});

Deno.test("garmin_get_activities: explicit range and limit", async () => {
  await withMockFetch(stepsHandler([]), async (calls) => {
    const result = await callTool("garmin_get_activities", {
      oldest: "2026-12-01",
      newest: "2026-12-19",
      limit: "5",
    });
    assertEquals(result.ok, true);
    const url = new URL(calls[1].url);
    assertEquals(url.searchParams.get("startDate"), "2026-12-01");
    assertEquals(url.searchParams.get("endDate"), "2026-12-19");
    assertEquals(url.searchParams.get("limit"), "5");
  });
});

Deno.test("garmin_get_activities: invalid limit returns a tool error", async () => {
  await withMockFetch(stepsHandler([]), async (calls) => {
    const result = await callTool("garmin_get_activities", { limit: "abc" });
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.message, "positive integer");
    }
    assertEquals(calls.length, 0);
  });
});

Deno.test("garmin_get_activity: fetches by id and rejects invalid ids", async () => {
  await withMockFetch(stepsHandler({ activityId: 123 }), async (calls) => {
    const ok = await callTool("garmin_get_activity", { id: "123" });
    assertEquals(ok.ok, true);
    assertEquals(calls[1].url, `${API_BASE}/activity-service/activity/123`);
    const bad = await callTool("garmin_get_activity", { id: "../123" });
    assertEquals(bad.ok, false);
    if (!bad.ok) {
      assertStringIncludes(bad.message, "positive integer");
    }
    assertEquals(calls.length, 2);
  });
});

Deno.test("garmin_get_dailies: queries summaries with explicit range", async () => {
  await withMockFetch(stepsHandler({}), async (calls) => {
    const result = await callTool("garmin_get_dailies", {
      oldest: "2026-12-01",
      newest: "2026-12-19",
    });
    assertEquals(result.ok, true);
    const url = new URL(calls[1].url);
    assertEquals(url.pathname, "/usersummary-service/v2/dailysummaries");
    assertEquals(url.searchParams.get("startDate"), "2026-12-01");
    assertEquals(url.searchParams.get("endDate"), "2026-12-19");
  });
});

Deno.test("garmin_get_dailies: defaults both dates to the Oslo clock", async () => {
  await withMockFetch(stepsHandler({}), async (calls) => {
    const result = await callTool("garmin_get_dailies", {});
    assertEquals(result.ok, true);
    const url = new URL(calls[1].url);
    const expectedOldest = todayInTimeZone(
      "Europe/Oslo",
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    );
    assertEquals(url.searchParams.get("startDate"), expectedOldest);
    assertEquals(url.searchParams.get("endDate"), garminToday());
  });
});

Deno.test("garmin_get_sleep: fetches a single date and validates input", async () => {
  await withMockFetch(stepsHandler({}), async (calls) => {
    const ok = await callTool("garmin_get_sleep", { date: "2026-12-19" });
    assertEquals(ok.ok, true);
    const url = new URL(calls[1].url);
    assertEquals(url.pathname, "/sleep-service/sleep/dailySleep");
    assertEquals(url.searchParams.get("date"), "2026-12-19");
    const bad = await callTool("garmin_get_sleep", { date: "2026-13-01" });
    assertEquals(bad.ok, false);
    assertEquals(calls.length, 2);
  });
});

Deno.test("garmin_get_sleep: defaults to today", async () => {
  await withMockFetch(stepsHandler({}), async (calls) => {
    const result = await callTool("garmin_get_sleep", {});
    assertEquals(result.ok, true);
    const url = new URL(calls[1].url);
    assertEquals(url.searchParams.get("date"), garminToday());
  });
});

Deno.test("garmin_get_hrv: queries the range endpoint and handles no data", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    (call) =>
      call.url === TOKEN_URL
        ? new Response(token, { status: 200 })
        : new Response(null, { status: 204 }),
    async (calls) => {
      const result = await callTool("garmin_get_hrv", {
        oldest: "2026-12-01",
        newest: "2026-12-19",
      });
      assertEquals(result.ok, true);
      assertEquals(
        calls[1].url,
        `${API_BASE}/hrv-service/hrv/daily/2026-12-01/2026-12-19`,
      );
      if (result.ok) {
        assertEquals(result.payload, null);
      }
    },
  );
});

Deno.test("garmin_get_hrv: defaults both dates to the Oslo clock", async () => {
  await withMockFetch(stepsHandler({}), async (calls) => {
    const result = await callTool("garmin_get_hrv", {});
    assertEquals(result.ok, true);
    const expectedOldest = todayInTimeZone(
      "Europe/Oslo",
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    );
    const url = new URL(calls[1].url);
    assertEquals(
      url.pathname,
      `/hrv-service/hrv/daily/${expectedOldest}/${garminToday()}`,
    );
  });
});

Deno.test("garmin_get_dailies: inverted range returns a tool error before any request", async () => {
  await withMockFetch(stepsHandler({}), async (calls) => {
    const result = await callTool("garmin_get_dailies", {
      oldest: "2026-12-19",
      newest: "2026-12-01",
    });
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.message, "Invalid date range");
    }
    assertEquals(calls.length, 0);
  });
});

Deno.test("garmin_get_dailies: newest alone can invert the default range", async () => {
  await withMockFetch(stepsHandler({}), async (calls) => {
    const result = await callTool("garmin_get_dailies", {
      newest: "2000-01-01",
    });
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.message, "Invalid date range");
    }
    assertEquals(calls.length, 0);
  });
});

Deno.test("garmin_get_activities: inverted range returns a tool error", async () => {
  await withMockFetch(stepsHandler([]), async (calls) => {
    const result = await callTool("garmin_get_activities", {
      oldest: "2026-12-19",
      newest: "2026-12-01",
    });
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(result.message, "Invalid date range");
    }
    assertEquals(calls.length, 0);
  });
});

Deno.test("getGarminAccessToken: concurrent forced refreshes share one request", async () => {
  const token = fakeJwt(futureExp());
  await withMockFetch(
    async (call) => {
      if (call.url === TOKEN_URL) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return new Response(token, { status: 200 });
      }
      return new Response("{}", { status: 200 });
    },
    async (calls) => {
      const [first, second] = await Promise.all([
        getGarminAccessToken(true),
        getGarminAccessToken(true),
      ]);
      assertEquals(first, token);
      assertEquals(second, token);
      assertEquals(calls.length, 1);
    },
  );
});
