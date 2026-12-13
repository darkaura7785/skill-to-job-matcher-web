/**
 * Vercel Serverless Function: /api/adzuna
 * Proxies Adzuna job searches using server-side environment variables so
 * API credentials are never exposed in client-side JavaScript.
 */

const VALID_COUNTRIES = new Set([
  'in', 'gb', 'us', 'ca', 'au', 'nz', 'de', 'fr', 'nl', 'pl',
  'br', 'mx', 'za', 'sg', 'ch', 'it', 'es',
]);

export async function GET(request) {
  const appId = (process.env.ADZUNA_APP_ID || '').trim();
  const appKey = (process.env.ADZUNA_APP_KEY || '').trim();
  if (!appId || !appKey) {
    return Response.json({ results: [] }, { status: 200 });
  }

  const { searchParams } = new URL(request.url);
  const role = (searchParams.get('role') || '').trim();
  const rawCountry = (searchParams.get('country') || 'in').trim().toLowerCase();
  const cc = VALID_COUNTRIES.has(rawCountry) ? rawCountry : 'in';

  if (!role) {
    return Response.json({ results: [] }, { status: 400 });
  }

  const upstream =
    `https://api.adzuna.com/v1/api/jobs/${cc}/search/1` +
    `?app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}` +
    `&results_per_page=15&what=${encodeURIComponent(role)}&content-type=application/json`;

  try {
    const res = await fetch(upstream, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.error('Adzuna upstream status:', res.status);
      return Response.json({ results: [] }, { status: 200 });
    }
    const payload = await res.json();
    return Response.json(
      { results: Array.isArray(payload.results) ? payload.results : [] },
      {
        status: 200,
        headers: { 'Cache-Control': 's-maxage=300, stale-while-revalidate=600' },
      },
    );
  } catch (err) {
    console.error('Adzuna proxy error:', err && err.message ? err.message : err);
    return Response.json({ results: [] }, { status: 200 });
  }
}
