// Origin-allowlisted CORS headers for every Edge Function.
//
// Allowed:
//   - Production Firebase Hosting:  https://tainan-cafe.web.app
//                                   https://tainan-cafe.firebaseapp.com
//   - Firebase preview channels:    https://tainan-cafe--<channel>.web.app
//   - Local dev:                    http://localhost[:port], http://127.0.0.1[:port]
//
// Disallowed origins get no Access-Control-Allow-Origin header, so the
// browser blocks the response. (Non-browser callers aren't affected by CORS;
// auth + rate limits are what protect the functions.)

const STATIC_ALLOWED_ORIGINS = new Set<string>([
  "https://tainan-cafe.web.app",
  "https://tainan-cafe.firebaseapp.com",
]);

const PATTERN_ALLOWED_ORIGINS: RegExp[] = [
  /^https:\/\/tainan-cafe--[a-z0-9-]+\.web\.app$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
];

export function isAllowedOrigin(origin: string | null): origin is string {
  if (!origin) return false;
  if (STATIC_ALLOWED_ORIGINS.has(origin)) return true;
  return PATTERN_ALLOWED_ORIGINS.some((re) => re.test(origin));
}

export function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin");
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

/** JSON response helper that always carries the request-specific CORS headers. */
export function jsonResponse(
  req: Request,
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...getCorsHeaders(req),
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

/** Preflight response. */
export function preflightResponse(req: Request): Response {
  return new Response("ok", { headers: getCorsHeaders(req) });
}
