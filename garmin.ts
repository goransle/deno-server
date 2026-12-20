const GARMIN_API_BASE = "https://personal.connectapi.garmin.com";
const GARMIN_TOKEN_URL =
  `${GARMIN_API_BASE}/personalapitoken-service/personal-api/personal-api-key/token`;
const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 60 * 1000;
const DEFAULT_TOKEN_TTL_MS = 23 * 60 * 60 * 1000;

let cachedToken: { token: string; expiresAt: number } | null = null;
let pendingToken: Promise<string> | null = null;

export function clearGarminTokenCache(): void {
  cachedToken = null;
  pendingToken = null;
}

function base64UrlDecode(value: string): string {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return atob(padded);
}

export function parseJwtExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1]));
    if (typeof payload.exp !== "number") {
      return null;
    }
    return payload.exp * 1000;
  } catch {
    return null;
  }
}

async function mintGarminAccessToken(): Promise<string> {
  const apiKey = Deno.env.get("GARMIN_API_KEY");
  if (!apiKey) {
    throw new Error("Missing GARMIN_API_KEY environment variable");
  }

  const response = await fetch(GARMIN_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": `ApiKey ${apiKey}`,
    },
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Garmin token request failed: ${response.status} ${response.statusText}${
        body ? `: ${body.slice(0, 500)}` : ""
      }`,
    );
  }

  const token = (await response.text()).trim();
  if (!token) {
    throw new Error("Garmin token endpoint returned an empty response");
  }

  const expiresAt = parseJwtExpiryMs(token) ??
    (Date.now() + DEFAULT_TOKEN_TTL_MS);
  cachedToken = { token, expiresAt };
  return token;
}

export async function getGarminAccessToken(
  forceRefresh = false,
): Promise<string> {
  if (
    !forceRefresh && cachedToken !== null &&
    cachedToken.expiresAt - TOKEN_EXPIRY_SAFETY_MARGIN_MS > Date.now()
  ) {
    return cachedToken.token;
  }
  if (pendingToken !== null) {
    return pendingToken;
  }

  const request = mintGarminAccessToken();
  pendingToken = request;
  try {
    return await request;
  } finally {
    if (pendingToken === request) {
      pendingToken = null;
    }
  }
}

async function garminRequest(
  path: string,
  query: URLSearchParams,
  token: string,
): Promise<Response> {
  const queryString = query.size > 0 ? `?${query.toString()}` : "";
  return await fetch(`${GARMIN_API_BASE}${path}${queryString}`, {
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/json",
    },
  });
}

export async function garminFetch(
  path: string,
  query: URLSearchParams = new URLSearchParams(),
): Promise<unknown> {
  let response = await garminRequest(path, query, await getGarminAccessToken());

  if (response.status === 401) {
    response = await garminRequest(
      path,
      query,
      await getGarminAccessToken(true),
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Garmin request failed: ${response.status} ${response.statusText}${
        body ? `: ${body.slice(0, 500)}` : ""
      }`,
    );
  }

  if (response.status === 204) {
    return null;
  }

  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export type GarminDailySteps = {
  calendarDate?: string;
  totalSteps?: number;
  totalDistance?: number;
  stepGoal?: number;
};

export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

function assertValidDate(value: string, label = "date"): void {
  if (!isValidDateString(value)) {
    throw new Error(`Invalid ${label} "${value}": expected YYYY-MM-DD`);
  }
}

function assertValidRange(startDate: string, endDate: string): void {
  if (startDate > endDate) {
    throw new Error(
      `Invalid date range: "${startDate}" is after "${endDate}"`,
    );
  }
}

export async function getDailySteps(
  startDate: string,
  endDate: string,
): Promise<GarminDailySteps[]> {
  for (const date of [startDate, endDate]) {
    assertValidDate(date);
  }
  assertValidRange(startDate, endDate);
  const payload = await garminFetch(
    `/usersummary-service/stats/steps/daily/${startDate}/${endDate}`,
  );
  if (!Array.isArray(payload)) {
    throw new Error("Unexpected Garmin steps response: expected an array");
  }
  return payload as GarminDailySteps[];
}

export const GARMIN_TIME_ZONE = "Europe/Oslo";

export function garminToday(): string {
  return todayInTimeZone(GARMIN_TIME_ZONE);
}

function defaultOldestDate(): string {
  const date = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  return todayInTimeZone(GARMIN_TIME_ZONE, date);
}

export type GarminActivitySearch = {
  startDate?: string;
  endDate?: string;
  limit?: number;
};

export async function searchActivities(
  options: GarminActivitySearch = {},
): Promise<unknown> {
  const { startDate = defaultOldestDate(), endDate, limit = 20 } = options;
  assertValidDate(startDate, "startDate");
  if (endDate !== undefined) {
    assertValidDate(endDate, "endDate");
    assertValidRange(startDate, endDate);
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`Invalid limit "${limit}": expected a positive integer`);
  }
  const query = new URLSearchParams({
    start: "0",
    limit: String(limit),
    startDate,
  });
  if (endDate !== undefined) {
    query.set("endDate", endDate);
  }
  return await garminFetch(
    "/activitylist-service/activities/search/activities",
    query,
  );
}

export async function getActivity(activityId: string): Promise<unknown> {
  if (!/^\d+$/.test(activityId) || Number(activityId) <= 0) {
    throw new Error(
      `Invalid activity id "${activityId}": expected a positive integer`,
    );
  }
  return await garminFetch(`/activity-service/activity/${activityId}`);
}

export async function getDailySummaries(
  startDate: string = defaultOldestDate(),
  endDate: string = garminToday(),
): Promise<unknown> {
  assertValidDate(startDate, "startDate");
  assertValidDate(endDate, "endDate");
  assertValidRange(startDate, endDate);
  return await garminFetch(
    "/usersummary-service/v2/dailysummaries",
    new URLSearchParams({ startDate, endDate }),
  );
}

export async function getDailySleep(
  date: string = garminToday(),
): Promise<unknown> {
  assertValidDate(date);
  return await garminFetch(
    "/sleep-service/sleep/dailySleep",
    new URLSearchParams({ date }),
  );
}

export async function getHrvSummaries(
  startDate: string = defaultOldestDate(),
  endDate: string = garminToday(),
): Promise<unknown> {
  assertValidDate(startDate, "startDate");
  assertValidDate(endDate, "endDate");
  assertValidRange(startDate, endDate);
  return await garminFetch(`/hrv-service/hrv/daily/${startDate}/${endDate}`);
}

export function todayInTimeZone(
  timeZone: string,
  now: Date = new Date(),
): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}
