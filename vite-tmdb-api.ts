import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { ProxyAgent, fetch as undiciFetch } from 'undici';

const TMDB_API_BASE = 'https://api.themoviedb.org/3';
const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p';
const TMDB_HOSTNAME = 'api.themoviedb.org';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_SEARCH_LENGTH = 200;
const MOVIE_PATH = /^\/api\/tmdb\/movie\/(\d{1,10})$/;
const IMAGE_PATH = /^\/[A-Za-z0-9._-]+$/;
const IMAGE_SIZES = new Set(['w92', 'w154', 'w185', 'w342', 'w500', 'w780']);

type MiddlewareNext = () => void;

const proxyUrl =
  process.env.HTTPS_PROXY ??
  process.env.https_proxy ??
  process.env.HTTP_PROXY ??
  process.env.http_proxy;

const noProxyHosts = (
  process.env.NO_PROXY ??
  process.env.no_proxy ??
  ''
)
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);

const shouldUseProxy =
  Boolean(proxyUrl) &&
  !noProxyHosts.some(
    (host) =>
      host === '*' ||
      TMDB_HOSTNAME === host ||
      TMDB_HOSTNAME.endsWith(`.${host}`),
  );

let proxyDispatcher: ProxyAgent | undefined;
if (proxyUrl && shouldUseProxy) {
  try {
    proxyDispatcher = new ProxyAgent(proxyUrl);
  } catch {
    proxyDispatcher = undefined;
  }
}

const sendJson = (
  response: ServerResponse,
  statusCode: number,
  body: unknown,
) => {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.end(JSON.stringify(body));
};

const normalizeLanguage = (value: string | null) =>
  value && /^[a-z]{2}(?:-[A-Z]{2})?$/.test(value) ? value : 'en-US';

const normalizePage = (value: string | null) => {
  if (value === null) return 1;
  const page = Number(value);
  return Number.isInteger(page) && page >= 1 && page <= 500 ? page : null;
};

const pad = (value: number) => String(value).padStart(2, '0');

/**
 * Server-side TMDB API bridge. The read token is captured in this Node-only
 * plugin and is never written to the client bundle or returned to the browser.
 */
export const tmdbApiPlugin = ({
  token,
}: {
  token: string | undefined;
}): Plugin => {
  const handleRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ) => {
    if (request.method !== 'GET') {
      sendJson(response, 405, { error: 'Method not allowed.' });
      return;
    }

    if (!token) {
      sendJson(response, 503, { error: 'TMDB is not configured.' });
      return;
    }

    if (url.pathname === '/api/tmdb/image') {
      const imagePath = url.searchParams.get('path') ?? '';
      const size = url.searchParams.get('size') ?? 'w500';

      if (!IMAGE_PATH.test(imagePath) || !IMAGE_SIZES.has(size)) {
        sendJson(response, 400, { error: 'Invalid image request.' });
        return;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const upstream = await undiciFetch(
          `${TMDB_IMAGE_BASE}/${size}${imagePath}`,
          {
            headers: { Accept: 'image/*' },
            signal: controller.signal,
            ...(proxyDispatcher ? { dispatcher: proxyDispatcher } : {}),
          },
        );

        if (!upstream.ok) {
          sendJson(response, upstream.status === 404 ? 404 : 502, {
            error: 'TMDB image is unavailable.',
          });
          return;
        }

        const image = Buffer.from(await upstream.arrayBuffer());
        response.statusCode = 200;
        response.setHeader(
          'Content-Type',
          upstream.headers.get('content-type') ?? 'image/jpeg',
        );
        response.setHeader('Cache-Control', 'public, max-age=86400');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.end(image);
      } catch {
        sendJson(
          response,
          controller.signal.aborted ? 504 : 502,
          {
            error: controller.signal.aborted
              ? 'TMDB image request timed out.'
              : 'TMDB image is unreachable.',
          },
        );
      } finally {
        clearTimeout(timeout);
      }
      return;
    }

    let upstreamPath: string;
    let cacheControl = 'public, max-age=60';
    const parameters = new URLSearchParams();

    if (url.pathname === '/api/tmdb/configuration') {
      upstreamPath = '/configuration';
      cacheControl = 'public, max-age=3600';
    } else if (url.pathname === '/api/tmdb/search/movie') {
      const query = (url.searchParams.get('query') ?? '').trim();
      if (!query) {
        sendJson(response, 400, { error: 'A search query is required.' });
        return;
      }
      if (query.length > MAX_SEARCH_LENGTH) {
        sendJson(response, 400, { error: 'The search query is too long.' });
        return;
      }

      const page = normalizePage(url.searchParams.get('page'));
      if (page === null) {
        sendJson(response, 400, {
          error: 'Page must be an integer between 1 and 500.',
        });
        return;
      }

      upstreamPath = '/search/movie';
      parameters.set('query', query);
      parameters.set('page', String(page));
      parameters.set(
        'language',
        normalizeLanguage(url.searchParams.get('language')),
      );
      parameters.set(
        'include_adult',
        url.searchParams.get('include_adult') === 'true' ? 'true' : 'false',
      );
    } else if (url.pathname === '/api/tmdb/discover/movie') {
      const month = Number(url.searchParams.get('month'));
      const year = Number(url.searchParams.get('year'));
      const currentYear = new Date().getFullYear();

      if (
        !Number.isInteger(month) ||
        month < 1 ||
        month > 12 ||
        !Number.isInteger(year) ||
        year < 1900 ||
        year > currentYear
      ) {
        sendJson(response, 400, {
          error: 'A valid release month and year are required.',
        });
        return;
      }

      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      upstreamPath = '/discover/movie';
      parameters.set(
        'language',
        normalizeLanguage(url.searchParams.get('language')),
      );
      parameters.set('sort_by', 'popularity.desc');
      parameters.set('include_adult', 'false');
      parameters.set('vote_count.gte', '10');
      parameters.set('page', '1');
      parameters.set(
        'primary_release_date.gte',
        `${year}-${pad(month)}-01`,
      );
      parameters.set(
        'primary_release_date.lte',
        `${year}-${pad(month)}-${pad(daysInMonth)}`,
      );
      cacheControl = 'public, max-age=3600';
    } else {
      const movieMatch = url.pathname.match(MOVIE_PATH);
      if (!movieMatch) {
        sendJson(response, 404, { error: 'Unknown TMDB endpoint.' });
        return;
      }

      upstreamPath = `/movie/${movieMatch[1]}`;
      parameters.set(
        'language',
        normalizeLanguage(url.searchParams.get('language')),
      );
      cacheControl = 'public, max-age=300';
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const upstream = await undiciFetch(
        `${TMDB_API_BASE}${upstreamPath}?${parameters.toString()}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
          ...(proxyDispatcher ? { dispatcher: proxyDispatcher } : {}),
        },
      );

      if (!upstream.ok) {
        const error =
          upstream.status === 401
            ? 'TMDB authentication failed.'
            : upstream.status === 404
              ? 'TMDB resource not found.'
              : upstream.status === 429
                ? 'TMDB rate limit reached.'
                : 'TMDB request failed.';
        sendJson(response, upstream.status, { error });
        return;
      }

      let payload: unknown;
      try {
        payload = await upstream.json();
      } catch {
        sendJson(response, 502, { error: 'TMDB returned an invalid response.' });
        return;
      }

      response.setHeader('Cache-Control', cacheControl);
      sendJson(response, 200, payload);
    } catch {
      if (controller.signal.aborted) {
        sendJson(response, 504, { error: 'TMDB request timed out.' });
        return;
      }
      sendJson(response, 502, { error: 'TMDB is unreachable.' });
    } finally {
      clearTimeout(timeout);
    }
  };

  const middleware = (
    request: IncomingMessage,
    response: ServerResponse,
    next: MiddlewareNext,
  ) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendJson(response, 400, { error: 'Invalid request URL.' });
      return;
    }

    if (!url.pathname.startsWith('/api/tmdb')) {
      next();
      return;
    }

    void handleRequest(request, response, url);
  };

  return {
    name: 'cosmic-journey-tmdb-api',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
};
