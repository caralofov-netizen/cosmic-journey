# Cosmic Journey — Historical Birth-Date Experience: Final Report

## Cause

The historical birth-date experience had never been implemented. The app only had the flow form → geocode → journey/reveal; there were no `intro`/`history` phases, no history components, no history endpoints, and no historical data sources wired up.

## Implementation

- **Phases** in `src/App.tsx`: phase union is now `'loading' | 'ready' | 'intro' | 'history' | 'journey' | 'arrived'`. A `pendingJourney` state stores the resolved destination + birth details; `prepareJourney` opens the date introduction instead of starting the animation.
- **New components**: `src/components/BirthIntro.tsx` (label "YOU WERE BORN ON", formatted date, place, "Discover Your Birth Era", Back) and `src/components/HistoryScreen.tsx` (title "THE WORLD WHEN YOU WERE BORN", sections Music / Movies / Famous People, per-section loading/error/retry, "Continue to Movies", "Continue to Famous People", "Continue to Your Journey", Back, "Retry Failed Sections", "Begin Your Cosmic Journey").
- **Server plugin `vite-history-api.ts`** (registered in `vite.config.ts` for dev and preview):
  - `/api/history/music?birthDate=YYYY-MM-DD` — picks the Billboard Hot 100 chart issue date in the birth month nearest/on-or-before the birth date; returns the No. 1 song, artist, rank, issue date, weeks at No. 1 (computed by walking back consecutive weeks), artwork URL, "Listen to Song" URL (iTunes search), `sourceLabel: "Billboard Hot 100 — United States"`, dataset/source links. In-memory caching with 6h TTL.
  - `/api/history/people?month=&year=` — QLever Wikidata SPARQL (with retry on 429), falls back to DBpedia SPARQL; then Wikipedia REST summaries supply bio, description, occupations, portrait, and Wikipedia link. Returns up to 6 people. All provider failures produce clear English JSON errors.
  - `/api/history/artwork?url=...` — server-side proxy for Apple (mzstatic.com) artwork only.
- **TMDB bridge `vite-tmdb-api.ts`** gained `/api/tmdb/discover/movie?month=&year=` (release-month filter, `sort_by=popularity.desc`, adult excluded) and `/api/tmdb/image?size=&path=` (proxy for TMDB poster images). Client `src/lib/tmdb.ts` gained `discoverMoviesByMonth`; `src/lib/history.ts` fetches music/movies/people and builds proxied poster URLs.
- **Scroll fix** in `HistoryScreen.scrollToSection`: computes the target offset inside `.history-shell` and sets `shell.scrollTop` (instant). The CSS `scroll-behavior: smooth` on `.history-shell` was removed, because smooth scrolling did not advance in the test tab and the shell snapped back to 0.
- Movie data note is displayed explicitly: ordered by current TMDB popularity, not a historical box-office ranking.

## Access Path (test: Test Traveler, Seattle, United States, June 12, 1995)

Form → Start Your Journey → intro ("YOU WERE BORN ON" / "June 12, 1995") → "Discover Your Birth Era" → "THE WORLD WHEN YOU WERE BORN" with Music, Movies, Famous People → "Begin Your Cosmic Journey" → journey (galaxy → Milky Way → Solar System → Earth → destination) → arrival reveal ("Test Traveler, You Were Born Here." / Seattle, United States / June 12, 1995) with Replay Journey and Edit My Details.

## API Results (June 1995)

- **Music** (`/api/history/music?birthDate=1995-06-12`): song "Have You Ever Really Loved A Woman?", artist Bryan Adams, rank No. 1, chart issue date 1995-06-10, 2 weeks at No. 1, artwork (proxied, 200 image/jpeg, ~150 KB), listen URL (Apple Music album), sourceLabel "Billboard Hot 100 — United States".
- **Movies** (`/api/tmdb/discover/movie?month=6&year=1995`): 20 results; top 3 shown: Apollo 13 (released 1995-06-30), Batman Forever (1995-06-16), Pocahontas (1995-06-16). Posters load through `/api/tmdb/image` (natural size 500×750). Overview and release date shown per movie; source TMDB link.
- **People** (`/api/history/people?month=6&year=1995`): 6 records (DBpedia fallback used at the time of testing; QLever was rate limited). Each shows name, birth date, professions, bio, Wikipedia link. (When QLever responded: Troye Sivan, Ferland Mendy, Clément Lenglet, Danna Paola, Eldor Shomurodov, Nicholas Latifi, with portraits.) Portraits may be absent on fallback records; initials placeholder is used.
- **Image proxies**: artwork 200 image/jpeg; TMDB poster 200 image/jpeg.
- **Continue navigation**: clicking "Continue to Movies" set `.history-shell.scrollTop` to 754 with the movies section at the panel top; Famous People → 1543; Your Journey → 2037.

## Build / Browser Results

- `npx tsc -b`: clean. `npm run build`: success (chunk-size warning only).
- `dist` contains "THE WORLD WHEN YOU WERE BORN", "YOU WERE BORN ON", "Begin Your Cosmic Journey", "Retry Failed Sections"; no `scroll-behavior: smooth` on the history shell.
- TMDB token is absent from `dist`, `src`, config files, and `.env.example` (token length 239, no match anywhere).
- Browser E2E (June 12, 1995): form → intro → history → all sections render, no section errors, music/poster/portrait images complete (poster 500 wide, portraits 330 wide), listen link present, Continue buttons scroll correctly, "Begin Your Cosmic Journey" entered `journey`, arrival/reveal shown, Replay Journey restarted the journey (phase back to `journey` immediately after click, then ran), Edit My Details returned to the form with values preserved.
- Preview on port 4176 serves the app and all history/TMDB endpoints.

## Limitations

- No public Billboard API key; music data comes from the archived Billboard Hot 100 dataset (github.com/mhollingshead/billboard-hot-100). Data reflects the archive, not live Billboard.
- Wikidata rate limits (HTTP 429) trigger the DBpedia fallback; DBpedia records generally have no portraits. QLever (qlever.dev) sometimes succeeds with portraits.
- Movie ordering uses current TMDB popularity; the UI notes this is not a historical box-office ranking.
- Births before 1958-08-04 have no Billboard charts; a clear English error is returned.
- Screenshots were not capturable in this environment (browser tab visibility restriction), so visual verification was DOM/computed-layout inspection only.
