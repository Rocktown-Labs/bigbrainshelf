import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { listPublicBooks } from "../lib/books-public";
import { buildSitemapXml, textResponse } from "../lib/seo-files";

export const prerender = false;

// The catalog read is the same complete-only projection the public
// storefront uses. A D1 failure still serves the static pages rather
// than a 500, so crawlers never lose the whole sitemap.
export const GET: APIRoute = async () => {
  const books = await listPublicBooks((env as any).DB).catch(() => []);
  return textResponse(buildSitemapXml(books), "application/xml; charset=utf-8");
};
