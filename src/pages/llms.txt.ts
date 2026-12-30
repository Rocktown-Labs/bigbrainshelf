import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { listPublicBooks } from "../lib/books-public";
import { listListeningShelfBooks } from "../lib/listening-shelf";
import { buildLlmsTxt, textResponse } from "../lib/seo-files";

export const prerender = false;

export const GET: APIRoute = async () => {
  const e = env as any;
  const [books, listening] = await Promise.all([
    listPublicBooks(e.DB).catch(() => []),
    listListeningShelfBooks(e).catch(() => []),
  ]);
  return textResponse(buildLlmsTxt(books, listening), "text/plain; charset=utf-8");
};
