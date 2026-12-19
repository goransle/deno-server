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
  if (!forceRefresh && pendingToken !== null) {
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

export async function getDailySteps(
  startDate: string,
  endDate: string,
): Promise<GarminDailySteps[]> {
  for (const date of [startDate, endDate]) {
    if (!isValidDateString(date)) {
      throw new Error(`Invalid date "${date}": expected YYYY-MM-DD`);
    }
  }
  const payload = await garminFetch(
    `/usersummary-service/stats/steps/daily/${startDate}/${endDate}`,
  );
  if (!Array.isArray(payload)) {
    throw new Error("Unexpected Garmin steps response: expected an array");
  }
  return payload as GarminDailySteps[];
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
