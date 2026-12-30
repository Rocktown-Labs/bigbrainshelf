// The books on the /audiobooks listening shelf, for the crawler
// files. Same rule as src/pages/audiobooks.astro: a cover and an
// audiobook make a book audio-published whatever its book status,
// and only rows whose probe finds at least one chapter in R2 are
// listed (the detail page would otherwise have nothing to play).

import { probeAudiobook } from "./audiobooks";

const PROBE_CONCURRENCY = 4;

export async function listListeningShelfBooks(e: any): Promise<any[]> {
  const { results } = await e.DB.prepare(
    "SELECT slug, public_slug, title, description, cover_key, audiobook_key, published_at FROM books WHERE cover_key IS NOT NULL AND audiobook_key IS NOT NULL ORDER BY title ASC",
  ).all();
  const rows = (results || []) as any[];
  const keep: boolean[] = new Array(rows.length).fill(false);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PROBE_CONCURRENCY, rows.length) }, async () => {
      while (next < rows.length) {
        const i = next++;
        const probe = await probeAudiobook(e, rows[i]).catch(() => null);
        keep[i] = Boolean(probe && probe.chapterCount > 0);
      }
    }),
  );
  return rows.filter((_, i) => keep[i]);
}
