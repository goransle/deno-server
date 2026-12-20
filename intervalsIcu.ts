const INTERVALS_API_BASE = "https://intervals.icu/api/v1";

export type IntervalsDateRange = {
  oldest?: string;
  newest?: string;
};

export type IntervalsActivitySearch = IntervalsDateRange & {
  fields?: string;
};

function defaultOldestDate(): string {
  const date = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

async function intervalsFetch(
  path: string,
  query: URLSearchParams = new URLSearchParams(),
): Promise<unknown> {
  const apiKey = Deno.env.get("INTERVALS_API_KEY");
  if (!apiKey) {
    throw new Error("Missing INTERVALS_API_KEY environment variable");
  }

  const authorization = `Basic ${btoa(`API_KEY:${apiKey}`)}`;
  const queryString = query ? `?${query.toString()}` : "";
  const url = `${INTERVALS_API_BASE}${path}${queryString}`;
  const response = await fetch(url, {
    headers: {
      "Authorization": authorization,
      "Accept": "application/json",
    },
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `intervals.icu request failed: ${response.status} ${response.statusText}${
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

export function getAthlete(): Promise<unknown> {
  return intervalsFetch("/athlete/me");
}

export function getActivities(
  options: IntervalsActivitySearch = {},
): Promise<unknown> {
  const { oldest = defaultOldestDate(), newest, fields } = options;
  const query = new URLSearchParams({ oldest });
  if (newest !== undefined) {
    query.set("newest", newest);
  }
  if (fields !== undefined) {
    query.set("fields", fields);
  }
  return intervalsFetch("/athlete/me/activities", query);
}

export async function getActivity(id: string): Promise<unknown> {
  if (!/^\d+$/.test(id)) {
    throw new Error('Parameter "id" must be a numeric activity id');
  }
  return await intervalsFetch(`/activity/${id}`);
}

export function getWellness(
  options: IntervalsDateRange = {},
): Promise<unknown> {
  const query = new URLSearchParams();
  if (options.oldest !== undefined) {
    query.set("oldest", options.oldest);
  }
  if (options.newest !== undefined) {
    query.set("newest", options.newest);
  }
  return intervalsFetch("/athlete/me/wellness", query);
}
