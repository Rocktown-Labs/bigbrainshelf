import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { listPublicShelfBooks } from "../lib/books-public";
import { buildLlmsTxt, textResponse } from "../lib/seo-files";

export const prerender = false;

// listPublicShelfBooks carries the bible title fallback, so books
// whose row title is still their slug get their real public title.
export const GET: APIRoute = async () => {
  const books = await listPublicShelfBooks((env as any).DB).catch(() => []);
  return textResponse(buildLlmsTxt(books), "text/plain; charset=utf-8");
};
