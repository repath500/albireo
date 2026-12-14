// Cache policy for static files. Asset filenames are not content-hashed, so code (CSS/JS) must revalidate
// quickly or a deploy would leave users on stale app code. Media rarely changes and gets a long cache.
// HTML and API responses are left untouched.
const MEDIA_RE = /\.(?:svg|png|jpe?g|webp|avif|gif|ico|woff2?|mp4|webm)$/;
const CODE_RE = /\.(?:css|js|mjs)$/;
export const STATIC_MEDIA_CACHE_CONTROL = "public, max-age=604800, stale-while-revalidate=86400";
export const STATIC_CODE_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=3600";
/** @deprecated kept for callers; equals the media policy. */
export const STATIC_ASSET_CACHE_CONTROL = STATIC_MEDIA_CACHE_CONTROL;

export function withStaticAssetCache(pathname: string, response: Response): Response {
  const policy = MEDIA_RE.test(pathname) ? STATIC_MEDIA_CACHE_CONTROL : CODE_RE.test(pathname) ? STATIC_CODE_CACHE_CONTROL : null;
  if (!policy || !response.ok) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", policy);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
