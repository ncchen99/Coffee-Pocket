/**
 * Returns the URL only if it parses as an absolute http(s) URL; otherwise null.
 * Use for every user / scraped URL rendered into <a href> — blocks `javascript:`,
 * `data:`, `vbscript:` and other script-capable schemes.
 */
export function safeHttpUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}
