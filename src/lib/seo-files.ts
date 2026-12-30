// Crawler files: /robots.txt, /sitemap.xml and /llms.txt.
//
// Pure builders so the routes stay one-liners and the tests can run
// them without D1. Only public storefront URLs belong here: the
// sitemap lists the static store pages, every complete book, and
// every listening page on the /audiobooks shelf (audio-published
// whatever the book status), by PUBLIC slug, never the internal one. Admin, account, API, cart,
// checkout, login and reader routes stay out of every file.

import { publicSlugFor } from "./public-slugs";
import {
  AUDIO_CLUB_ANNUAL_PRICE_CENTS,
  AUDIO_CLUB_PRICE_CENTS,
  AUDIO_PRICE_CENTS,
  CLUB_ANNUAL_PRICE_CENTS,
  CLUB_PRICE_CENTS,
  GIFT_SET_PRICE_CENTS,
  resolveClubCartLine,
  STANDARD_DIGITAL_PRICE_CENTS,
  STANDARD_PRINT_PRICE_CENTS,
} from "./offers";

export interface SitemapBook {
  slug: string;
  public_slug?: string | null;
  title?: string | null;
  description?: string | null;
  published_at?: string | number | null;
}

/** Public storefront pages that always exist (each verified 200). */
export const STATIC_PUBLIC_PATHS = [
  "/",
  "/audiobooks",
  "/clubs",
  "/clubs/book-club",
  "/clubs/audio-club",
  "/meet-the-cast",
  "/about",
  "/contact",
  "/shipping",
  "/privacy",
  "/terms",
] as const;

/** Paths crawlers should skip (private or per-visitor). */
export const DISALLOWED_PATHS = [
  "/admin",
  "/account",
  "/api/",
  "/cart",
  "/checkout",
  "/login",
  "/signup",
  "/onboarding",
  "/order",
  "/read/",
  "/v/",
] as const;

// Same origin as SITE_ORIGIN in ./i18n, which imports astro:i18n and
// so cannot load in the bun test runner.
const SITE_ORIGIN = "https://bigbrainshelf.com";

const SEO_CACHE_CONTROL = "public, max-age=3600";

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function absolute(path: string): string {
  return new URL(path, SITE_ORIGIN).href;
}

function lastmodFor(book: SitemapBook): string | null {
  const raw = book.published_at;
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  const date = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(raw));
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

export function buildRobotsTxt(): string {
  return [
    "User-agent: *",
    "Allow: /",
    ...DISALLOWED_PATHS.map((p) => `Disallow: ${p}`),
    "",
    `Sitemap: ${absolute("/sitemap.xml")}`,
    "",
  ].join("\n");
}

/** Public slug for URLs, or "" when a row has no usable slug. */
function urlSlug(book: SitemapBook): string {
  return encodeURIComponent(publicSlugFor(book));
}

/**
 * @param books complete books (the storefront catalog).
 * @param listening books on the /audiobooks shelf: cover, audiobook
 *   and at least one chapter in R2 (see lib/listening-shelf.ts).
 */
export function buildSitemapXml(
  books: readonly SitemapBook[],
  listening: readonly SitemapBook[] = [],
): string {
  const entries: { loc: string; lastmod: string | null }[] = STATIC_PUBLIC_PATHS.map((p) => ({
    loc: absolute(p),
    lastmod: null,
  }));
  const seen = new Set(entries.map((e) => e.loc));
  const add = (path: string, lastmod: string | null) => {
    const loc = absolute(path);
    if (seen.has(loc)) return;
    seen.add(loc);
    entries.push({ loc, lastmod });
  };
  for (const book of books) {
    const slug = urlSlug(book);
    if (slug) add(`/books/${slug}`, lastmodFor(book));
  }
  for (const book of listening) {
    const slug = urlSlug(book);
    if (slug) add(`/audiobooks/${slug}`, lastmodFor(book));
  }
  const body = entries
    .map(
      (e) =>
        `  <url><loc>${escapeXml(e.loc)}</loc>${e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : ""}</url>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

const usd = (cents: number) => `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}`;

/** One line of Markdown link text, with no brackets or newlines. */
function linkText(value: string): string {
  return value.replace(/[\[\]\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

/** A short one-line summary: the first sentence, capped at ~200 chars. */
function oneLine(value: string | null | undefined): string {
  const t = linkText(String(value || ""));
  if (!t) return "";
  const first = t.match(/^.*?[.!?](\s|$)/)?.[0]?.trim() || t;
  if (first.length <= 200) return first;
  const cut = first.slice(0, 197);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 120)).trim()}...`;
}

function linkLines(books: readonly SitemapBook[], base: string): string {
  return books
    .filter((book) => urlSlug(book))
    .map((book) => {
      const title = linkText(String(book.title || publicSlugFor(book)));
      const summary = oneLine(book.description);
      return `- [${title}](${absolute(`${base}/${urlSlug(book)}`)})${summary ? `: ${summary}` : ""}`;
    })
    .join("\n");
}

export function buildLlmsTxt(
  books: readonly SitemapBook[],
  listening: readonly SitemapBook[] = [],
): string {
  const bookClub = resolveClubCartLine("book-club", "quarterly");
  const audioClub = resolveClubCartLine("audio-club", "monthly");
  const bookLines = linkLines(books, "/books");
  const listeningLines = linkLines(listening, "/audiobooks");
  return `# Big Brain Shelf

> Picture, coloring, and audio books on tech, money, and courage, told so kids can get it. For curious kids ages 4 to 8 and the grown-ups reading along.

Every book comes as a digital bundle (${usd(STANDARD_DIGITAL_PRICE_CENTS)}), a full color printed book with digital included (${usd(STANDARD_PRINT_PRICE_CENTS)}), and, where the book has both, a Gift Set with the printed storybook and printed coloring book (${usd(GIFT_SET_PRICE_CENTS)}). Books with an audiobook also sell the audiobook on its own (${usd(AUDIO_PRICE_CENTS)}). The introduction and first chapter of every audiobook are free to hear.

## Books

${bookLines || `- [The shelf](${absolute("/")})`}
${listeningLines ? `\n## Audiobooks\n\n${listeningLines}\n` : ""}
## Clubs

- [The Book Club](${absolute("/clubs/book-club")}): ${usd(CLUB_PRICE_CENTS)} every 3 months or ${usd(CLUB_ANNUAL_PRICE_CENTS)} a year. ${bookClub?.productDescription ?? ""}
- [The Audio Club](${absolute("/clubs/audio-club")}): ${usd(AUDIO_CLUB_PRICE_CENTS)} a month or ${usd(AUDIO_CLUB_ANNUAL_PRICE_CENTS)} a year. ${audioClub?.productDescription ?? ""}

## More

- [Shop the shelf](${absolute("/")})
- [Audiobooks](${absolute("/audiobooks")})
- [Meet the Cast](${absolute("/meet-the-cast")})
- [About](${absolute("/about")})
- [Shipping and returns](${absolute("/shipping")})
- [Contact](${absolute("/contact")})
- [Privacy](${absolute("/privacy")})
- [Terms](${absolute("/terms")})
`;
}

export function textResponse(body: string, contentType: string): Response {
  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": SEO_CACHE_CONTROL,
    },
  });
}
