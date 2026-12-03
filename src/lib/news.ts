import { redis } from "@/lib/redis";

export type NewsArticle = {
  uuid: string;
  title: string;
  description: string;
  url: string;
  imageUrl: string | null;
  source: string;
  publishedAt: string;
};

const CACHE_KEY = "news:top";
const REFRESH_KEY = "news:refresh";
// Free tier limits (https://www.thenewsapi.com/pricing)
const DAILY_REQUEST_LIMIT = 25;
const ARTICLES_PER_REQUEST = 3;
const REFRESH_INTERVAL_SECONDS = Math.ceil((24 * 60 * 60) / DAILY_REQUEST_LIMIT);
const MAX_ARTICLES = 9;
const NEWS_API_URL = "https://api.thenewsapi.com/v1/news/top";

type TheNewsApiArticle = {
  uuid: string;
  title: string;
  description: string;
  url: string;
  image_url: string | null;
  source: string;
  published_at: string;
};

type TheNewsApiResponse = {
  data: TheNewsApiArticle[];
};

function toArticle(raw: TheNewsApiArticle): NewsArticle {
  return {
    uuid: raw.uuid,
    title: raw.title,
    description: raw.description,
    url: raw.url,
    imageUrl: raw.image_url,
    source: raw.source,
    publishedAt: raw.published_at,
  };
}

async function fetchFromUpstream(): Promise<NewsArticle[]> {
  const apiKey = process.env.NEWS_API_KEY;
  if (!apiKey) {
    throw new Error("NEWS_API_KEY is not set");
  }

  const url = new URL(NEWS_API_URL);
  url.searchParams.set("api_token", apiKey);
  url.searchParams.set("language", "en");
  url.searchParams.set("locale", "us");

  url.searchParams.set("exclude_categories", "sports");

  url.searchParams.set("limit", String(ARTICLES_PER_REQUEST));

  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) {
    throw new Error(`thenewsapi.com request failed: ${res.status}`);
  }

  const body = (await res.json()) as TheNewsApiResponse;
  return body.data.map(toArticle);
}

function mergeArticles(
  latest: NewsArticle[],
  previous: NewsArticle[],
): NewsArticle[] {
  const latestIds = new Set(latest.map((article) => article.uuid));
  return [
    ...latest,
    ...previous.filter((article) => !latestIds.has(article.uuid)),
  ].slice(0, MAX_ARTICLES);
}

// Redis errors are left to propagate: fetching without a cache would spend the daily quota within a few page loads.
export async function getTopNews(): Promise<NewsArticle[]> {
  const cached = await redis.get(CACHE_KEY);
  const previousArticles = cached ? (JSON.parse(cached) as NewsArticle[]) : [];

  // Only one page load can claim each refresh, and a failed refresh isn't retried until the next interval.
  const claimedRefresh = await redis.set(
    REFRESH_KEY,
    "1",
    "EX",
    REFRESH_INTERVAL_SECONDS,
    "NX",
  );
  if (!claimedRefresh) {
    return previousArticles;
  }

  try {
    const articles = mergeArticles(await fetchFromUpstream(), previousArticles);
    await redis.set(CACHE_KEY, JSON.stringify(articles));
    return articles;
  } catch (error) {
    if (previousArticles.length === 0) {
      throw error;
    }
    console.warn("Failed to refresh news; showing stale articles.", error);
    return previousArticles;
  }
}
