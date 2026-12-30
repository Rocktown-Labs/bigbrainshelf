import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { listPublicBooks } from "../lib/books-public";
import { listListeningShelfBooks } from "../lib/listening-shelf";
import { buildSitemapXml, textResponse } from "../lib/seo-files";

export const prerender = false;

// Complete books come from the same complete-only projection the
// storefront uses; listening pages from the /audiobooks shelf rule.
// A D1 or R2 failure still serves the static pages rather than a 500,
// so crawlers never lose the whole sitemap.
export const GET: APIRoute = async () => {
  const e = env as any;
  const [books, listening] = await Promise.all([
    listPublicBooks(e.DB).catch(() => []),
    listListeningShelfBooks(e).catch(() => []),
  ]);
  return textResponse(buildSitemapXml(books, listening), "application/xml; charset=utf-8");
};
