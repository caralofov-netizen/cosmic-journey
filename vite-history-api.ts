import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { ProxyAgent, fetch as undiciFetch } from 'undici';

const BILLBOARD_ARCHIVE_BASE =
  'https://raw.githubusercontent.com/mhollingshead/billboard-hot-100/main';
const QLEVER_ENDPOINT = 'https://qlever.dev/api/wikidata';
const WIKIPEDIA_API = 'https://en.wikipedia.org';
const ITUNES_API = 'https://itunes.apple.com';

const REQUEST_TIMEOUT_MS = 18_000;
const CHART_CACHE_MS = 6 * 60 * 60 * 1000;
const PEOPLE_CACHE_MS = 6 * 60 * 60 * 1000;
const ITUNES_CACHE_MS = 12 * 60 * 60 * 1000;

type MiddlewareNext = () => void;

type ChartSong = {
  song: string;
  artist: string;
  this_week: number;
  last_week: number | null;
  peak_position: number;
  weeks_on_chart: number;
};

type ChartPayload = {
  date: string;
  data: ChartSong[];
};

type ItunesTrack = {
  trackName?: string;
  artistName?: string;
  artworkUrl100?: string;
  trackViewUrl?: string;
  collectionName?: string;
};

type SparqlBinding = { value: string };
type SparqlResponse = {
  results?: {
    bindings?: Array<Record<string, SparqlBinding>>;
  };
};

type WikipediaSummary = {
  title?: string;
  extract?: string;
  description?: string;
  thumbnail?: { source?: string; width?: number; height?: number };
  content_urls?: { desktop?: { page?: string } };
};

type PersonCandidate = {
  id: string;
  name: string;
  birthDate: string;
  wikipediaUrl: string;
  sitelinks: number;
};

type PersonResult = {
  name: string;
  birthDate: string;
  professions: string[];
  description: string;
  bio: string;
  portraitUrl: string | null;
  wikipediaUrl: string;
};

const proxyUrl =
  process.env.HTTPS_PROXY ??
  process.env.https_proxy ??
  process.env.HTTP_PROXY ??
  process.env.http_proxy;

const noProxyHosts = (process.env.NO_PROXY ?? process.env.no_proxy ?? '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);

const shouldUseProxy = Boolean(proxyUrl) && !noProxyHosts.some((host) => host === '*');

let proxyDispatcher: ProxyAgent | undefined;
if (proxyUrl && shouldUseProxy) {
  try {
    proxyDispatcher = new ProxyAgent(proxyUrl);
  } catch {
    proxyDispatcher = undefined;
  }
}

const providerFetch = (url: string, init: RequestInit = {}) =>
  undiciFetch(url, {
    ...init,
    ...(proxyDispatcher ? { dispatcher: proxyDispatcher } : {}),
  });

class ProviderError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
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

const cache = new Map<string, { expires: number; value: unknown }>();

const getCached = <T>(key: string): T | null => {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expires < Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value as T;
};

const setCached = (key: string, value: unknown, ttl: number) => {
  cache.set(key, { expires: Date.now() + ttl, value });
};

const fetchJson = async <T>(
  url: string,
  init: RequestInit,
  providerName: string,
): Promise<T> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await providerFetch(url, {
      ...init,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new ProviderError(
        response.status === 429
          ? `${providerName} rate limit reached. Please retry in a moment.`
          : `${providerName} returned an unexpected response (${response.status}).`,
      );
    }

    try {
      return (await response.json()) as T;
    } catch {
      throw new ProviderError(`${providerName} returned an invalid response.`);
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (controller.signal.aborted) {
      throw new ProviderError(`${providerName} request timed out.`);
    }
    throw new ProviderError(`${providerName} is unreachable.`);
  } finally {
    clearTimeout(timeout);
  }
};

const pad = (value: number) => String(value).padStart(2, '0');

const parseBirthDate = (value: string | null) => {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day, iso: value };
};

const parseMonthYear = (url: URL) => {
  const month = Number(url.searchParams.get('month'));
  const year = Number(url.searchParams.get('year'));
  const now = new Date();
  if (
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isInteger(year) ||
    year < 1900 ||
    year > now.getFullYear()
  ) {
    return null;
  }
  return { month, year };
};

const monthName = (month: number) =>
  [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ][month - 1] ?? '';

const getValidChartDates = async () => {
  const cached = getCached<string[]>('billboard:dates');
  if (cached) return cached;

  const dates = await fetchJson<unknown>(
    `${BILLBOARD_ARCHIVE_BASE}/valid_dates.json`,
    { headers: { Accept: 'application/json', 'User-Agent': 'CosmicJourney/1.0' } },
    'The Billboard chart archive',
  );

  if (
    !Array.isArray(dates) ||
    dates.length === 0 ||
    !dates.every((date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))
  ) {
    throw new ProviderError('The Billboard chart archive returned invalid data.');
  }

  const sorted = [...dates].sort();
  setCached('billboard:dates', sorted, 24 * 60 * 60 * 1000);
  return sorted;
};

const getChart = async (date: string) => {
  const cached = getCached<ChartPayload>(`billboard:chart:${date}`);
  if (cached) return cached;

  const chart = await fetchJson<ChartPayload>(
    `${BILLBOARD_ARCHIVE_BASE}/date/${date}.json`,
    { headers: { Accept: 'application/json', 'User-Agent': 'CosmicJourney/1.0' } },
    'The Billboard chart archive',
  );

  if (!chart || !Array.isArray(chart.data) || chart.data.length === 0) {
    throw new ProviderError('The Billboard chart archive returned invalid data.');
  }

  setCached(`billboard:chart:${date}`, chart, CHART_CACHE_MS);
  return chart;
};

const chartIssueForBirthDate = (dates: string[], birthDate: string) => {
  const monthPrefix = birthDate.slice(0, 7);
  const inMonth = dates.filter((date) => date.startsWith(monthPrefix));

  if (inMonth.length > 0) {
    const onOrBefore = inMonth.filter((date) => date <= birthDate);
    return onOrBefore.length > 0
      ? onOrBefore[onOrBefore.length - 1]
      : inMonth[0];
  }

  const onOrBefore = dates.filter((date) => date <= birthDate);
  return onOrBefore.length > 0 ? onOrBefore[onOrBefore.length - 1] : null;
};

const normalizeText = (value: string) =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const sameSong = (left: ChartSong, right: ChartSong) =>
  normalizeText(left.song) === normalizeText(right.song) &&
  normalizeText(left.artist) === normalizeText(right.artist);

const countWeeksAtNumberOne = async (
  dates: string[],
  issueDate: string,
  topSong: ChartSong,
) => {
  let weeks = 1;
  const index = dates.indexOf(issueDate);
  if (index < 0) return weeks;

  for (let cursor = index - 1; cursor >= 0 && weeks < 20; cursor -= 1) {
    const previous = await getChart(dates[cursor]);
    const previousTop =
      previous.data.find((song) => song.this_week === 1) ?? previous.data[0];
    if (!previousTop || !sameSong(previousTop, topSong)) break;
    weeks += 1;
  }

  return weeks;
};

const findItunesTrack = async (song: string, artist: string) => {
  const cacheKey = `itunes:${normalizeText(song)}:${normalizeText(artist)}`;
  const cached = getCached<ItunesTrack | null>(cacheKey);
  if (cached !== null) return cached;

  const url = new URL(`${ITUNES_API}/search`);
  url.searchParams.set('term', `${song} ${artist}`);
  url.searchParams.set('entity', 'song');
  url.searchParams.set('limit', '8');
  url.searchParams.set('country', 'US');

  try {
    const payload = await fetchJson<{ results?: ItunesTrack[] }>(
      url.toString(),
      { headers: { Accept: 'application/json', 'User-Agent': 'CosmicJourney/1.0' } },
      'The Apple Music catalogue',
    );

    const results = Array.isArray(payload.results) ? payload.results : [];
    const songKey = normalizeText(song);
    const artistKey = normalizeText(artist).split(' ')[0] ?? '';
    const matched =
      results.find((track) => {
        if (!track.trackName || !track.artistName) return false;
        const trackKey = normalizeText(track.trackName);
        const trackArtist = normalizeText(track.artistName);
        return (
          (trackKey.includes(songKey) || songKey.includes(trackKey)) &&
          (trackArtist.includes(artistKey) || artistKey.includes(trackArtist))
        );
      }) ?? null;

    setCached(cacheKey, matched, ITUNES_CACHE_MS);
    return matched;
  } catch {
    // Artwork and a listening link are optional. The chart itself still renders.
    setCached(cacheKey, null, 60 * 60 * 1000);
    return null;
  }
};

const handleArtwork = async (response: ServerResponse, url: URL) => {
  const source = url.searchParams.get('url');
  if (!source) {
    sendJson(response, 400, { error: 'An artwork URL is required.' });
    return;
  }

  let target: URL;
  try {
    target = new URL(source);
  } catch {
    sendJson(response, 400, { error: 'Invalid artwork URL.' });
    return;
  }

  const host = target.hostname.toLowerCase();
  if (
    target.protocol !== 'https:' ||
    !(host === 'mzstatic.com' || host.endsWith('.mzstatic.com'))
  ) {
    sendJson(response, 400, { error: 'Artwork host is not allowed.' });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const upstream = await providerFetch(target.toString(), {
      headers: { Accept: 'image/*', 'User-Agent': 'CosmicJourney/1.0' },
      signal: controller.signal,
    });

    if (!upstream.ok) {
      sendJson(response, upstream.status === 404 ? 404 : 502, {
        error: 'Artwork is unavailable.',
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
    sendJson(response, controller.signal.aborted ? 504 : 502, {
      error: controller.signal.aborted
        ? 'Artwork request timed out.'
        : 'Artwork is unreachable.',
    });
  } finally {
    clearTimeout(timeout);
  }
};

const handleMusic = async (response: ServerResponse, url: URL) => {
  const birth = parseBirthDate(url.searchParams.get('birthDate'));
  if (!birth) {
    sendJson(response, 400, {
      error: 'A valid birth date in YYYY-MM-DD format is required.',
    });
    return;
  }

  const dates = await getValidChartDates();
  const issueDate = chartIssueForBirthDate(dates, birth.iso);

  if (!issueDate) {
    sendJson(response, 422, {
      error:
        'Billboard Hot 100 charts begin on August 4, 1958, so there is no historical chart for this birth month.',
    });
    return;
  }

  const chart = await getChart(issueDate);
  const topSong =
    chart.data.find((song) => song.this_week === 1) ?? chart.data[0];

  if (!topSong) {
    sendJson(response, 502, {
      error: 'The Billboard chart archive did not contain a chart entry.',
    });
    return;
  }

  const weeksAtNumberOne = await countWeeksAtNumberOne(
    dates,
    issueDate,
    topSong,
  );
  const itunes = await findItunesTrack(topSong.song, topSong.artist);
  const artworkSource = itunes?.artworkUrl100
    ? itunes.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.')
    : null;
  const artworkUrl = artworkSource
    ? `/api/history/artwork?url=${encodeURIComponent(artworkSource)}`
    : null;

  response.setHeader('Cache-Control', 'public, max-age=1800');
  sendJson(response, 200, {
    song: topSong.song,
    artist: topSong.artist,
    rank: topSong.this_week,
    chartDate: issueDate,
    weeksAtNumberOne,
    artworkUrl,
    listenUrl: itunes?.trackViewUrl ?? null,
    sourceLabel: 'Billboard Hot 100 — United States',
    sourceUrl: `https://www.billboard.com/charts/hot-100/${issueDate}/`,
    datasetUrl: 'https://github.com/mhollingshead/billboard-hot-100',
  });
};

const sparqlQuery = async (query: string) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await providerFetch(QLEVER_ENDPOINT, {
        method: 'POST',
        headers: {
          Accept: 'application/sparql-results+json',
          'Content-Type': 'application/sparql-query',
          'User-Agent': 'CosmicJourney/1.0 (birth history feature)',
        },
        body: query,
        signal: controller.signal,
        ...(proxyDispatcher ? { dispatcher: proxyDispatcher } : {}),
      });

      if (response.status === 429 && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
        continue;
      }

      if (!response.ok) {
        throw new ProviderError(
          response.status === 429
            ? 'Wikidata rate limit reached. Please retry in a moment.'
            : 'Wikidata could not be reached.',
        );
      }

      try {
        return (await response.json()) as SparqlResponse;
      } catch {
        throw new ProviderError('Wikidata returned an invalid response.');
      }
    }

    throw new ProviderError('Wikidata rate limit reached. Please retry in a moment.');
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (controller.signal.aborted) {
      throw new ProviderError('Wikidata request timed out.');
    }
    throw new ProviderError('Wikidata is unreachable.');
  } finally {
    clearTimeout(timeout);
  }
};

const qidFromUrl = (value: string) => value.split('/').pop() ?? '';

const getPeopleCandidates = async (month: number, year: number) => {
  try {
    return await getQleverPeopleCandidates(month, year);
  } catch {
    return await getDbpediaPeopleCandidates(month, year);
  }
};

const getQleverPeopleCandidates = async (month: number, year: number) => {
  const start = `${year}-${pad(month)}-01T00:00:00Z`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const end = `${nextYear}-${pad(nextMonth)}-01T00:00:00Z`;

  const query = `
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX schema: <http://schema.org/>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
PREFIX wikibase: <http://wikiba.se/ontology#>
SELECT ?person ?label ?dob ?article ?sitelinks WHERE {
  ?person wdt:P31 wd:Q5;
          wdt:P569 ?dob;
          wikibase:sitelinks ?sitelinks;
          rdfs:label ?label.
  FILTER(LANG(?label) = "en")
  FILTER(?dob >= "${start}"^^xsd:dateTime && ?dob < "${end}"^^xsd:dateTime)
  ?article schema:about ?person;
           schema:isPartOf <https://en.wikipedia.org/>.
}
ORDER BY DESC(?sitelinks)
LIMIT 14
`;

  const payload = await sparqlQuery(query);
  const bindings = payload.results?.bindings ?? [];
  const seen = new Set<string>();

  return bindings
    .map((binding) => {
      const personUrl = binding.person?.value ?? '';
      const id = qidFromUrl(personUrl);
      const article = binding.article?.value ?? '';
      const label = binding.label?.value ?? '';
      const dob = binding.dob?.value ?? '';
      const sitelinks = Number(binding.sitelinks?.value ?? 0);
      if (!id || !article || !label || !dob) return null;
      return {
        id,
        name: label,
        birthDate: dob.slice(0, 10),
        wikipediaUrl: article,
        sitelinks: Number.isFinite(sitelinks) ? sitelinks : 0,
      } satisfies PersonCandidate;
    })
    .filter((person): person is PersonCandidate => {
      if (!person || seen.has(person.id)) return false;
      seen.add(person.id);
      return true;
    });
};

const getDbpediaPeopleCandidates = async (month: number, year: number) => {
  const start = `${year}-${pad(month)}-01`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const end = `${nextYear}-${pad(nextMonth)}-01`;

  const query = `
PREFIX dbo: <http://dbpedia.org/ontology/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?person ?name ?birth WHERE {
  ?person a dbo:Person;
          dbo:birthDate ?birth;
          rdfs:label ?name.
  FILTER(LANG(?name) = "en")
  FILTER(?birth >= "${start}"^^xsd:date && ?birth < "${end}"^^xsd:date)
}
LIMIT 40
`;

  const url = new URL('https://dbpedia.org/sparql');
  url.searchParams.set('format', 'json');
  url.searchParams.set('query', query);

  const payload = await fetchJson<SparqlResponse>(
    url.toString(),
    {
      headers: {
        Accept: 'application/sparql-results+json',
        'User-Agent': 'CosmicJourney/1.0 (birth history feature)',
      },
    },
    'DBpedia',
  );

  const seen = new Set<string>();
  const people: PersonCandidate[] = [];

  for (const binding of payload.results?.bindings ?? []) {
    const personUrl = binding.person?.value ?? '';
    const name = binding.name?.value ?? '';
    const birth = binding.birth?.value ?? '';
    const resource = decodeURIComponent(
      personUrl.split('/resource/').pop() ?? '',
    );
    if (!resource || !name || !birth) continue;
    if (seen.has(resource)) continue;
    seen.add(resource);
    people.push({
      id: resource,
      name,
      birthDate: birth.slice(0, 10),
      wikipediaUrl: `https://en.wikipedia.org/wiki/${resource}`,
      sitelinks: 0,
    });
  }

  return people;
};

const getOccupations = async (people: PersonCandidate[]) => {
  const qidPeople = people.filter((person) => /^Q\d+$/.test(person.id));
  if (qidPeople.length === 0) return new Map<string, string[]>();

  const values = qidPeople
    .map((person) => `<http://www.wikidata.org/entity/${person.id}>`)
    .join('\n  ');

  const query = `
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT ?person ?occupationLabel WHERE {
  VALUES ?person {
  ${values}
  }
  ?person wdt:P106 ?occupation.
  ?occupation rdfs:label ?occupationLabel.
  FILTER(LANG(?occupationLabel) = "en")
}
`;

  try {
    const payload = await sparqlQuery(query);
    const labels = new Map<string, string[]>();
    for (const binding of payload.results?.bindings ?? []) {
      const id = qidFromUrl(binding.person?.value ?? '');
      const label = binding.occupationLabel?.value;
      if (!id || !label) continue;
      const current = labels.get(id) ?? [];
      if (!current.includes(label)) current.push(label);
      labels.set(id, current);
    }
    return labels;
  } catch {
    return new Map<string, string[]>();
  }
};

const getWikipediaSummary = async (person: PersonCandidate) => {
  const url = new URL(person.wikipediaUrl);
  const title = decodeURIComponent(
    url.pathname.replace(/^\/wiki\//, '').replace(/_/g, ' '),
  );
  const summaryUrl = `${WIKIPEDIA_API}/api/rest_v1/page/summary/${encodeURIComponent(title)}?redirect=true`;

  const summary = await fetchJson<WikipediaSummary>(
    summaryUrl,
    {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'CosmicJourney/1.0 (birth history feature)',
      },
    },
    'Wikipedia',
  );

  if (!summary.extract || summary.extract.trim().length === 0) {
    return null;
  }

  return {
    title: summary.title ?? person.name,
    bio: summary.extract.trim().slice(0, 900),
    description: summary.description?.trim() ?? '',
    portraitUrl: summary.thumbnail?.source ?? null,
    wikipediaUrl: summary.content_urls?.desktop?.page ?? person.wikipediaUrl,
  };
};

const handlePeople = async (response: ServerResponse, url: URL) => {
  const monthYear = parseMonthYear(url);
  if (!monthYear) {
    sendJson(response, 400, {
      error: 'A valid birth month and year are required.',
    });
    return;
  }

  const cacheKey = `people:${monthYear.year}-${pad(monthYear.month)}`;
  const cached = getCached<{
    people: PersonResult[];
    sourceLabel: string;
  }>(cacheKey);
  if (cached) {
    response.setHeader('Cache-Control', 'public, max-age=1800');
    sendJson(response, 200, cached);
    return;
  }

  const candidates = await getPeopleCandidates(monthYear.month, monthYear.year);
  if (candidates.length === 0) {
    response.setHeader('Cache-Control', 'public, max-age=1800');
    sendJson(response, 200, {
      people: [],
      sourceLabel: 'Wikidata + Wikipedia',
      message: `No notable Wikipedia biographies were found for people born in ${monthName(monthYear.month)} ${monthYear.year}.`,
    });
    return;
  }

  const occupations = await getOccupations(candidates.slice(0, 10));
  const summaries = await Promise.allSettled(
    candidates.slice(0, 10).map((person) => getWikipediaSummary(person)),
  );

  const people: PersonResult[] = [];
  summaries.forEach((result, index) => {
    if (result.status !== 'fulfilled' || !result.value) return;
    const candidate = candidates[index];
    const summary = result.value;
    const professionList = occupations.get(candidate.id) ?? [];
    people.push({
      name: summary.title,
      birthDate: candidate.birthDate,
      professions:
        professionList.length > 0
          ? professionList.slice(0, 3)
          : summary.description
            ? [summary.description]
            : [],
      description: summary.description,
      bio: summary.bio,
      portraitUrl: summary.portraitUrl,
      wikipediaUrl: summary.wikipediaUrl,
    });
  });

  if (people.length === 0) {
    throw new ProviderError(
      'Wikipedia did not return any biographies for this birth month.',
    );
  }

  const payload = {
    people: people.slice(0, 6),
    sourceLabel: 'Wikidata + Wikipedia',
    sourceUrl: 'https://www.wikidata.org/',
  };

  setCached(cacheKey, payload, PEOPLE_CACHE_MS);
  response.setHeader('Cache-Control', 'public, max-age=1800');
  sendJson(response, 200, payload);
};

/**
 * Server-side historical data bridge for the Billboard Hot 100 archive,
 * Wikidata, and Wikipedia. No credentials are used or exposed here.
 */
export const historyApiPlugin = (): Plugin => {
  const handleRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ) => {
    if (request.method !== 'GET') {
      sendJson(response, 405, { error: 'Method not allowed.' });
      return;
    }

    try {
      if (url.pathname === '/api/history/artwork') {
        await handleArtwork(response, url);
        return;
      }

      if (url.pathname === '/api/history/music') {
        await handleMusic(response, url);
        return;
      }

      if (url.pathname === '/api/history/people') {
        await handlePeople(response, url);
        return;
      }

      sendJson(response, 404, { error: 'Unknown history endpoint.' });
    } catch (error) {
      if (error instanceof ProviderError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      sendJson(response, 502, {
        error: 'The historical data service is temporarily unavailable.',
      });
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

    if (!url.pathname.startsWith('/api/history')) {
      next();
      return;
    }

    void handleRequest(request, response, url);
  };

  return {
    name: 'cosmic-journey-history-api',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
};
