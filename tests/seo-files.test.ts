// Crawler file tests for src/lib/seo-files.ts: robots allows the
// store and points at the sitemap, the sitemap lists absolute HTTPS
// public URLs by public slug (never the internal slug, never private
// routes), and llms.txt is Markdown with an H1, a summary and links.
// Run with: bun tests/seo-files.test.ts
import { readFileSync } from "node:fs";
import {
  buildLlmsTxt,
  buildRobotsTxt,
  buildSitemapXml,
  escapeXml,
  STATIC_PUBLIC_PATHS,
} from "../src/lib/seo-files";

let failures = 0;
function assert(cond: any, label: string) {
  if (cond) console.log("PASS:", label);
  else { failures += 1; console.error("FAIL:", label); }
}

const books = [
  { slug: "mastery", public_slug: "mira-the-heron-and-the-still-water", title: "Mira the Heron and the Still Water", cover_key: "c.png", has_audiobook: 1, published_at: 1767225600 },
  { slug: "docker", public_slug: null, title: "Docker & Friends", cover_key: null, has_audiobook: 1, published_at: null },
];

const robots = buildRobotsTxt();
assert(robots.startsWith("User-agent: *\nAllow: /\n"), "robots opens with User-agent * and Allow /");
assert(robots.includes("Sitemap: https://bigbrainshelf.com/sitemap.xml"), "robots names the absolute sitemap");
assert(robots.includes("Disallow: /admin") && robots.includes("Disallow: /api/") && robots.includes("Disallow: /account"), "robots keeps admin, api and account out");
for (const bot of ["GPTBot", "ClaudeBot", "Google-Extended", "PerplexityBot"]) {
  assert(!robots.includes(bot), `robots does not single out ${bot}`);
}

const xml = buildSitemapXml(books);
const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
assert(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), "sitemap has an XML declaration");
assert(locs.every((l) => l.startsWith("https://bigbrainshelf.com/")), "every sitemap URL is absolute HTTPS on the store origin");
assert(new Set(locs).size === locs.length, "no duplicate sitemap URLs");
for (const p of STATIC_PUBLIC_PATHS) assert(locs.includes(`https://bigbrainshelf.com${p}`), `sitemap lists ${p}`);
assert(locs.includes("https://bigbrainshelf.com/books/mira-the-heron-and-the-still-water"), "book listed by public slug");
assert(!locs.some((l) => l.endsWith("/books/mastery")), "internal slug never appears when a public slug exists");
assert(locs.includes("https://bigbrainshelf.com/audiobooks/mira-the-heron-and-the-still-water"), "listening page for a book with cover and audiobook");
assert(locs.includes("https://bigbrainshelf.com/books/docker"), "book with no public slug yet falls back to its slug");
assert(!locs.includes("https://bigbrainshelf.com/audiobooks/docker"), "no listening page without a cover (that route 404s)");
assert(xml.includes("<lastmod>2026-01-01</lastmod>"), "published_at seconds become a lastmod date");
assert(!/\/(admin|account|api|cart|checkout|login|read)\b/.test(locs.join(" ")), "no private routes in the sitemap");
assert(escapeXml("a&b<c>\"'") === "a&amp;b&lt;c&gt;&quot;&apos;", "escapeXml covers all five entities");
assert(buildSitemapXml([]).includes("<loc>https://bigbrainshelf.com/</loc>"), "empty catalog still serves the static pages");

const llms = buildLlmsTxt(books);
assert(llms.startsWith("# Big Brain Shelf\n\n> "), "llms.txt opens with an H1 and a summary");
assert(llms.includes("[Mira the Heron and the Still Water](https://bigbrainshelf.com/books/mira-the-heron-and-the-still-water)"), "llms.txt links books by public title and slug");
assert(llms.includes("$12.99") && llms.includes("$24.99") && llms.includes("$35"), "llms.txt prices come from offers.ts");
assert(!llms.includes("—"), "llms.txt has no em dashes");
assert(!llms.includes("mastery"), "llms.txt never names an internal slug that has a public one");

// The routes stay outside the admin/API gate: the middleware only
// guards /admin and /api/, so these paths must not move under them.
for (const f of ["robots.txt.ts", "sitemap.xml.ts", "llms.txt.ts"]) {
  const src = readFileSync(new URL(`../src/pages/${f}`, import.meta.url), "utf8");
  assert(src.includes("export const GET"), `${f} exports GET`);
}
const seoHead = readFileSync(new URL("../src/components/SeoHead.astro", import.meta.url), "utf8");
assert(seoHead.includes('replace(/</g, "\\\\u003c")'), "SeoHead escapes < inside JSON-LD");

if (failures) { console.error(`${failures} failure(s)`); process.exit(1); }
console.log("all seo-files tests passed");
