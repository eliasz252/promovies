import path from "path";
import fs from "fs";
import {
  CatalogCategory,
  CatalogItem,
  CategorySyncSummary,
  MediaType,
  SyncOptions,
  SyncStats,
} from "./catalogTypes";
import {
  tmdbClient,
  TMDBRawItem,
  mapWithConcurrencyLimit,
  assertTMDBEnvConfig,
} from "./tmdbClient";
import {
  CatalogTransaction,
  saveSyncHistoryLog,
  writeStructuredLog,
} from "./catalogStore";

/**
 * Normalizes raw TMDB item into clean CatalogItem shape
 */
function normalizeTMDBItem(
  raw: TMDBRawItem,
  category: CatalogCategory,
  rank: number | null = null,
  logoPath: string | null = null
): Omit<CatalogItem, "created_at" | "updated_at"> {
  const mediaType: MediaType =
    raw.media_type === "tv" || (!raw.title && raw.name) ? "tv" : "movie";
  const title = raw.title || raw.name || raw.original_title || raw.original_name || "Untitled";
  const releaseDate = raw.release_date || raw.first_air_date || "";

  const genreIds =
    Array.isArray(raw.genre_ids) && raw.genre_ids.length > 0
      ? raw.genre_ids
      : Array.isArray((raw as any).genres)
      ? (raw as any).genres.map((g: any) => (typeof g === "object" ? g.id : g))
      : [];

  return {
    tmdb_id: raw.id,
    media_type: mediaType,
    title,
    overview: raw.overview || "",
    poster_path: raw.poster_path || null,
    backdrop_path: raw.backdrop_path || raw.poster_path || null,
    logo_path: logoPath,
    release_date: releaseDate,
    vote_average: raw.vote_average ? Number(raw.vote_average.toFixed(1)) : 0.0,
    genre_ids: genreIds,
    category,
    rank,
    is_active: true,
  };
}

/**
 * Filter items by date within next 30 days
 */
function filterNext30Days(items: TMDBRawItem[]): TMDBRawItem[] {
  const now = new Date();
  const todayStr = now.toISOString().split("T")[0];

  const future = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000);
  const maxDateStr = future.toISOString().split("T")[0];

  const matched = items.filter((item) => {
    const d = item.release_date || item.first_air_date;
    if (!d) return false;
    return d >= todayStr && d <= maxDateStr;
  });

  if (matched.length < 10) {
    const futureOnly = items.filter((item) => {
      const d = item.release_date || item.first_air_date;
      return d && d >= todayStr;
    });
    return futureOnly.length >= 8 ? futureOnly : items.slice(0, 20);
  }

  return matched;
}

/**
 * Optional image downloader for local caching in public/catalog/
 */
async function downloadImagesLocally(
  items: Omit<CatalogItem, "created_at" | "updated_at">[]
): Promise<void> {
  const catalogDir = path.join(process.cwd(), "public", "catalog");
  if (!fs.existsSync(catalogDir)) {
    fs.mkdirSync(catalogDir, { recursive: true });
  }

  for (const item of items) {
    if (item.poster_path && !item.poster_path.startsWith("/catalog/")) {
      const ext = path.extname(item.poster_path) || ".jpg";
      const fileName = `poster_${item.tmdb_id}${ext}`;
      const dest = path.join(catalogDir, fileName);
      if (!fs.existsSync(dest)) {
        try {
          const res = await fetch(`https://image.tmdb.org/t/p/w500${item.poster_path}`);
          if (res.ok) {
            const buf = Buffer.from(await res.arrayBuffer());
            fs.writeFileSync(dest, buf);
            item.poster_path = `/catalog/${fileName}`;
          }
        } catch {
          // Keep remote TMDB path on download error
        }
      } else {
        item.poster_path = `/catalog/${fileName}`;
      }
    }
  }
}

/**
 * Dispatch webhook/email alert on sync failure
 */
async function sendFailureAlert(error: Error, stats: SyncStats): Promise<void> {
  const webhookUrl = process.env.SYNC_ALERT_WEBHOOK_URL;
  const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
  const telegramChatId = process.env.TELEGRAM_CHAT_ID;

  const alertMessage =
    `🚨 [ProMovies] CONTENT SYNC FAILURE ALERT 🚨\n\n` +
    `Time: ${stats.started_at}\n` +
    `Error: ${error.message}\n` +
    `Log File: ${stats.log_file}\n` +
    `Categories affected: ${Object.keys(stats.categories).join(", ")}`;

  // 1. Webhook (Discord / Slack / Generic)
  if (webhookUrl) {
    try {
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: alertMessage,
          text: alertMessage,
          title: "ProMovies Content Sync Failed",
          color: 15158332, // Red
        }),
      });
      console.log("[Alert] Webhook notification dispatched.");
    } catch (err: any) {
      console.error("[Alert] Failed to dispatch webhook alert:", err.message);
    }
  }

  // 2. Telegram Bot alert
  if (telegramToken && telegramChatId) {
    try {
      await fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: telegramChatId,
          text: alertMessage,
        }),
      });
      console.log("[Alert] Telegram notification dispatched.");
    } catch (err: any) {
      console.error("[Alert] Failed to send Telegram alert:", err.message);
    }
  }
}

/**
 * Main Daily Content Sync Execution Engine
 */
export async function runCatalogSync(
  options: SyncOptions = {}
): Promise<SyncStats> {
  const startTime = Date.now();
  const dateStr = new Date().toISOString().split("T")[0];
  const logFileName = `content-sync-${dateStr}.log`;

  writeStructuredLog(
    logFileName,
    "==========================================================="
  );
  writeStructuredLog(
    logFileName,
    `START: Automated Daily Catalog Sync initiated at ${new Date().toISOString()}`
  );

  const initialSummary = (cat: CatalogCategory, mode: "rebuild" | "upsert_with_soft_delete"): CategorySyncSummary => ({
    category: cat,
    mode,
    added: 0,
    updated: 0,
    removed: 0,
    total_active: 0,
  });

  const stats: SyncStats = {
    started_at: new Date().toISOString(),
    completed_at: "",
    duration_ms: 0,
    status: "success",
    total_added: 0,
    total_updated: 0,
    total_removed: 0,
    categories: {
      featured: initialSummary("featured", "rebuild"),
      top10: initialSummary("top10", "rebuild"),
      now_playing: initialSummary("now_playing", "rebuild"),
      trending_tv: initialSummary("trending_tv", "rebuild"),
      upcoming: initialSummary("upcoming", "upsert_with_soft_delete"),
      top_rated: initialSummary("top_rated", "upsert_with_soft_delete"),
      trending_movies: initialSummary("trending_movies", "rebuild"),
    },
    error_messages: [],
    log_file: logFileName,
  };

  const transaction = new CatalogTransaction();

  try {
    // -------------------------------------------------------------------------
    // STEP 0: Validate Environment Configuration (Fails loudly if missing)
    // -------------------------------------------------------------------------
    assertTMDBEnvConfig();

    // -------------------------------------------------------------------------
    // STEP 1: Parallel Fetch Discovery Feeds (Concurrency limit 3)
    // -------------------------------------------------------------------------
    writeStructuredLog(
      logFileName,
      "Step 1: Fetching discovery feeds with concurrency limit 3..."
    );

    const nowDate = new Date();
    const shiftDateStr = (deltaDays: number) =>
      new Date(nowDate.getTime() + deltaDays * 24 * 60 * 60 * 1000)
        .toISOString()
        .split("T")[0];
    const todayStr = shiftDateStr(0);
    const currentYear = nowDate.getUTCFullYear();
    const nextYear = currentYear + 1;
    const prevYear = currentYear - 1;
    const nextYearEndStr = `${nextYear}-12-31`;

    const feedTasks = [
      {
        name: "trending_movies",
        fetcher: async () => {
          const [p1, p2, p3] = await Promise.all([
            tmdbClient.getTrendingMoviesDay(1).catch(() => []),
            tmdbClient.getTrendingMoviesDay(2).catch(() => []),
            tmdbClient.getTrendingMoviesDay(3).catch(() => []),
          ]);
          return [...p1, ...p2, ...p3];
        },
      },
      {
        name: "trending_movies_week",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getTrendingMoviesWeek(1).catch(() => []),
            tmdbClient.getTrendingMoviesWeek(2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "popular_movies",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getPopularMovies(1).catch(() => []),
            tmdbClient.getPopularMovies(2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "trending_tv",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getTrendingTvDay(1).catch(() => []),
            tmdbClient.getTrendingTvDay(2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "trending_tv_week",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getTrendingTvWeek(1).catch(() => []),
            tmdbClient.getTrendingTvWeek(2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "discover_tv",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getDiscoverTv(1).catch(() => []),
            tmdbClient.getDiscoverTv(2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "now_playing",
        fetcher: async () => {
          const [p1, p2, p3] = await Promise.all([
            tmdbClient.getNowPlayingMovies(1).catch(() => []),
            tmdbClient.getNowPlayingMovies(2).catch(() => []),
            tmdbClient.getNowPlayingMovies(3).catch(() => []),
          ]);
          return [...p1, ...p2, ...p3];
        },
      },
      {
        name: "upcoming",
        fetcher: async () => {
          const [p1, p2, p3] = await Promise.all([
            tmdbClient.getUpcomingMovies(1).catch(() => []),
            tmdbClient.getUpcomingMovies(2).catch(() => []),
            tmdbClient.getUpcomingMovies(3).catch(() => []),
          ]);
          return [...p1, ...p2, ...p3];
        },
      },
      {
        name: "top_rated_movies",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getTopRatedMovies(1).catch(() => []),
            tmdbClient.getTopRatedMovies(2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "top_rated_tv",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getTopRatedTv(1).catch(() => []),
            tmdbClient.getTopRatedTv(2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "popular_tv",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getPopularTv(1).catch(() => []),
            tmdbClient.getPopularTv(2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "priority_marquee_movies",
        fetcher: async () => {
          const marqueeIds = [
            969681, // Spider-Man: Brand New Day
            687163, // Project Hail Mary
            1368337, // The Odyssey
            1058424, // Hope
            1765072, // You Can See Everything
            791523, // Wildwood
            1400940, // Clayface
            1101412, // Fall 2: Deadpoint
            858035, // Klara and the Sun
            980431, // Avatar Aang: The Last Airbender
            1153576, // Street Fighter
            1423191, // Resident Evil
            1311031, // Demon Slayer: Kimetsu no Yaiba Infinity Castle
            1477104, // Shaun the Sheep: The Beast of Mossy Bottom
            1780005, // Surviving Hurricane Otis
            1371730, // Love Language
            1377237, // Runner
            1452110, // Clean Hands
            1003596, // Avengers: Doomsday
            1170608, // Dune: Part Three
            1300968, // The Hunger Games: Sunrise on the Reaping
            1381071, // Godzilla Minus Zero
            1562642, // Ghost Soldier
            1538497, // Hexed
            656908, // Ramayana: Rise of a Legend
            1117898, // The Cat in the Hat
            1567605, // Ebenezer
            891621, // Wild Horse Nine
            1294189, // The Mongoose
            1657630, // The Awakening
            1596275, // Drive - The Pretenders
            1260649, // Jumanji: Open World
            1391239, // The Debut
            1300926, // The Angry Birds Movie 3
            1286656, // I Play Rocky
            1400336, // Focker-in-Law
            1131943, // Madden
            940009, // Ray Gunn
            1507696, // Apocalypse Z: New World
            1813355, // A Story of Derry
            1571955, // Collision Course
            1283515, // Verity
            1148365, // Matchbox the Movie
            1727734, // Ali G: Who Iz I?
            1453407, // Gajab Raat
            1375441, // Primetime
            1137888, // The Man with the Bag
            1379537, // The Gallerist
            1078446, // Violent Night 2
            1280115, // Way of the Warrior Kid
            1595124, // Steps
            1480665, // The Hunchback, Soul of Paris
            1588626, // In a Holidaze
            1551025, // Guarding Stars
            1457866, // THE FURTHER MIS-ADVENTURES OF CLIFF BOOTH
            1452168, // Behemoth!
            1519780, // Diary of a Wimpy Kid Christmas: The Getaway
            1584720, // Recep Ivedik 8: On Tab
            1492198, // Artificial
            1421903, // Werwulf
            1255833, // Whalefall
            1263337, // Heart of the Beast
            1402181, // Scene
            1458300, // The Mosquito Bowl
            1417668, // Star Wars: Starfighter
            911916,  // Spider-Man: Beyond the Spider-Verse
            1401586, // Sonic the Hedgehog 4
            1384758, // Ice Age: Boiling Point
            1440769, // The Beekeeper 2
            421892,  // Shrek 5
            1288438, // Godzilla x Kong: Supernova
            1177369, // The Legend of Zelda
            953295,  // Voltron
          ];
          const results = await Promise.all(
            marqueeIds.map((id) => tmdbClient.getMovie(id).catch(() => null))
          );
          return results.filter((m): m is TMDBRawItem => m !== null && !!m.title && !!m.poster_path);
        },
      },
      {
        name: "discover_movies_current",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getDiscoverMovies(currentYear, 1).catch(() => []),
            tmdbClient.getDiscoverMovies(currentYear, 2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "discover_movies_prev",
        fetcher: async () => {
          const [p1] = await Promise.all([
            tmdbClient.getDiscoverMovies(prevYear, 1).catch(() => []),
          ]);
          return [...p1];
        },
      },
      {
        name: "discover_recent_releases",
        fetcher: async () => {
          const recentStart = shiftDateStr(-45);
          const recentEnd = shiftDateStr(14);
          const [p1, p2] = await Promise.all([
            tmdbClient.getDiscoverUpcomingMovies(recentStart, recentEnd, 1).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies(recentStart, recentEnd, 2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "discover_upcoming",
        fetcher: async () => {
          const [p1, p2, p3, pNext1, pNext2] = await Promise.all([
            tmdbClient.getDiscoverUpcomingMovies(todayStr, `${currentYear}-12-31`, 1).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies(todayStr, `${currentYear}-12-31`, 2).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies(todayStr, `${currentYear}-12-31`, 3).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies(`${nextYear}-01-01`, nextYearEndStr, 1).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies(`${nextYear}-01-01`, nextYearEndStr, 2).catch(() => []),
          ]);
          return [...p1, ...p2, ...p3, ...pNext1, ...pNext2];
        },
      },
    ];

    const feedResults = await mapWithConcurrencyLimit(
      feedTasks,
      async (task) => {
        try {
          const results = await task.fetcher();
          writeStructuredLog(
            logFileName,
            `  ✓ Fetched ${task.name}: ${results.length} items.`
          );
          return { name: task.name, results };
        } catch (err: any) {
          const msg = `Failed to fetch feed ${task.name}: ${err.message}`;
          writeStructuredLog(logFileName, `  ✗ ${msg}`);
          stats.error_messages.push(msg);
          return { name: task.name, results: [] as TMDBRawItem[] };
        }
      },
      options.concurrency || 3
    );

    const feeds: Record<string, TMDBRawItem[]> = {};
    for (const res of feedResults) {
      feeds[res.name] = res.results;
    }

    // -------------------------------------------------------------------------
    // STEP 2: Process Category Logic
    // -------------------------------------------------------------------------

    // Build live feed rank lookup sets for dynamic Featured & Top 10 rotation
    const trendingDayRank = new Map<number, number>();
    (feeds.trending_movies || []).forEach((m, i) => {
      if (m.id && !trendingDayRank.has(m.id)) trendingDayRank.set(m.id, i);
    });
    const trendingWeekIds = new Set<number>(
      (feeds.trending_movies_week || []).map((m) => m.id).filter(Boolean)
    );
    const nowPlayingRank = new Map<number, number>();
    (feeds.now_playing || []).forEach((m, i) => {
      if (m.id && !nowPlayingRank.has(m.id)) nowPlayingRank.set(m.id, i);
    });

    const getRecencyBoost = (releaseDate?: string): number => {
      if (!releaseDate) return 0;
      if (releaseDate >= shiftDateStr(-30) && releaseDate <= shiftDateStr(7)) return 160;
      if (releaseDate >= shiftDateStr(-60) && releaseDate <= shiftDateStr(14)) return 110;
      if (releaseDate >= shiftDateStr(-120) && releaseDate <= shiftDateStr(21)) return 65;
      if (releaseDate >= shiftDateStr(-240)) return 25;
      return 0;
    };

    // --- CATEGORY A: Top 10 Today ---
    // Live New Movies from TMDB's daily trending & now_playing feeds, dynamically ranked 1–10
    writeStructuredLog(logFileName, "Step 2A: Processing Top 10 Today (Dynamic Live Ranking)...");
    const recentCutoffTop10 = shiftDateStr(-365);
    const top10MaxDate = shiftDateStr(7);
    const top10Combined = [
      ...(feeds.trending_movies || []),
      ...(feeds.now_playing || []),
      ...(feeds.discover_recent_releases || []),
      ...(feeds.trending_movies_week || []),
      ...(feeds.popular_movies || []),
      ...(feeds.discover_movies_current || []),
      ...(feeds.priority_marquee_movies || []),
    ];
    const top10Map = new Map<number, TMDBRawItem>();
    for (const item of top10Combined) {
      const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
      const rel = item.release_date || "";
      const isRecent = rel >= recentCutoffTop10 && rel <= top10MaxDate;
      const hasRating = (item.vote_average || 0) > 0 && (item.vote_count || 0) >= 5;
      if (item.id && isMovie && item.poster_path && item.backdrop_path && isRecent && hasRating && !top10Map.has(item.id)) {
        top10Map.set(item.id, item);
      }
    }
    // Fallback if needed: relax date/rating constraints to guarantee 10 items
    if (top10Map.size < 10) {
      for (const item of top10Combined) {
        const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
        if (item.id && isMovie && item.poster_path && item.backdrop_path && !top10Map.has(item.id)) {
          top10Map.set(item.id, item);
          if (top10Map.size >= 10) break;
        }
      }
    }

    const scoreTop10Item = (m: TMDBRawItem): number => {
      const dayIdx = trendingDayRank.get(m.id);
      const npIdx = nowPlayingRank.get(m.id);
      const dayBoost = dayIdx !== undefined ? Math.max(20, 200 - dayIdx * 6) : 0;
      const npBoost = npIdx !== undefined ? Math.max(15, 140 - npIdx * 4) : 0;
      const weekBoost = trendingWeekIds.has(m.id) ? 45 : 0;
      const recency = getRecencyBoost(m.release_date);
      const voteBonus = (m.vote_count || 0) >= 20 ? (m.vote_average || 0) * 12 : 0;
      return (m.popularity || 0) + dayBoost + npBoost + weekBoost + recency + voteBonus;
    };

    const sortedTop10 = Array.from(top10Map.values()).sort(
      (a, b) => scoreTop10Item(b) - scoreTop10Item(a)
    );
    const top10Candidates = sortedTop10.slice(0, 10);

    const top10Items: Omit<CatalogItem, "created_at" | "updated_at">[] =
      top10Candidates.map((raw, idx) =>
        normalizeTMDBItem(raw, "top10", idx + 1)
      );

    // --- CATEGORY B: Featured Pool ---
    // Top 8 NEW MOVIES for the hero banner: automatically rotates every 12h based on live trending, recency & logos
    writeStructuredLog(
      logFileName,
      "Step 2B: Processing Featured Pool (Dynamic Live Rotation) & fetching stylized title logos..."
    );
    const featuredMinDate = shiftDateStr(-240);
    const featuredMaxDate = shiftDateStr(30);
    const featuredPool = [
      ...(feeds.trending_movies || []),
      ...(feeds.now_playing || []),
      ...(feeds.discover_recent_releases || []),
      ...(feeds.trending_movies_week || []),
      ...(feeds.popular_movies || []),
      ...(feeds.discover_movies_current || []),
      ...(feeds.upcoming || []),
      ...(feeds.priority_marquee_movies || []),
    ];
    const featuredMap = new Map<number, TMDBRawItem>();
    for (const item of featuredPool) {
      const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
      const rel = item.release_date || "";
      const isFresh = rel >= featuredMinDate && rel <= featuredMaxDate;
      if (item.id && isMovie && item.backdrop_path && item.poster_path && isFresh && !featuredMap.has(item.id)) {
        featuredMap.set(item.id, item);
      }
    }
    if (featuredMap.size < 14) {
      for (const item of featuredPool) {
        const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
        if (item.id && isMovie && item.backdrop_path && item.poster_path && !featuredMap.has(item.id)) {
          featuredMap.set(item.id, item);
          if (featuredMap.size >= 14) break;
        }
      }
    }

    const scoreFeaturedItem = (m: TMDBRawItem): number => {
      const dayIdx = trendingDayRank.get(m.id);
      const npIdx = nowPlayingRank.get(m.id);
      const dayBoost = dayIdx !== undefined ? Math.max(30, 220 - dayIdx * 7) : 0;
      const npBoost = npIdx !== undefined ? Math.max(20, 150 - npIdx * 4) : 0;
      const weekBoost = trendingWeekIds.has(m.id) ? 50 : 0;
      const recency = getRecencyBoost(m.release_date);
      const relVote = (m.vote_count || 0) >= 15 ? (m.vote_average || 0) * 18 : 110;
      return (m.popularity || 0) + dayBoost + npBoost + weekBoost + recency + relVote;
    };

    const featuredShortlist = Array.from(featuredMap.values())
      .filter((m) => (m.popularity || 0) >= 20 || (m.vote_count || 0) >= 10 || trendingDayRank.has(m.id) || nowPlayingRank.has(m.id))
      .sort((a, b) => scoreFeaturedItem(b) - scoreFeaturedItem(a))
      .slice(0, 14);

    // Fetch stylized PNG logos concurrently for top shortlist, then select best 8 (preferring items with logos)
    const shortlistWithLogos = await mapWithConcurrencyLimit(
      featuredShortlist,
      async (raw) => {
        const logoPath = await tmdbClient.getTitleLogo(raw.id, "movie");
        return { raw, logoPath };
      },
      3
    );

    const withLogos = shortlistWithLogos.filter((entry) => Boolean(entry.logoPath));
    const withoutLogos = shortlistWithLogos.filter((entry) => !entry.logoPath);
    const chosenFeatured = [...withLogos, ...withoutLogos].slice(0, 8);

    const featuredWithLogos = chosenFeatured.map((entry, idx) => {
      writeStructuredLog(
        logFileName,
        `  Featured #${idx + 1} "${entry.raw.title || entry.raw.name}" (TMDB ${entry.raw.id}) -> logo: ${entry.logoPath || "none"}`
      );
      return normalizeTMDBItem(entry.raw, "featured", idx + 1, entry.logoPath);
    });

    // --- CATEGORY C: Now Playing / New & Popular ---
    writeStructuredLog(logFileName, "Step 2C: Processing Now Playing...");
    const nowPlayingMap = new Map<number, TMDBRawItem>();
    for (const raw of [
      ...(feeds.now_playing || []),
      ...(feeds.discover_recent_releases || []).filter((m) => (m.release_date || "") <= todayStr),
    ]) {
      if (raw.id && raw.poster_path && !nowPlayingMap.has(raw.id)) {
        nowPlayingMap.set(raw.id, raw);
      }
    }
    const nowPlayingItems: Omit<CatalogItem, "created_at" | "updated_at">[] = Array.from(
      nowPlayingMap.values()
    )
      .slice(0, 60)
      .map((raw) => normalizeTMDBItem(raw, "now_playing"));

    // --- CATEGORY D: Trending TV Shows ---
    // Premium streaming TV series (filtered against talk shows, news, and soap operas)
    writeStructuredLog(logFileName, "Step 2D: Processing Trending TV Shows (Quality Filtered)...");
    const trendingTvPool = [
      ...(feeds.popular_tv || []),
      ...(feeds.trending_tv_week || []),
      ...(feeds.discover_tv || []),
      ...(feeds.trending_tv || []),
    ];
    const tvMap = new Map<number, TMDBRawItem>();
    for (const item of trendingTvPool) {
      if (!item.id || tvMap.has(item.id)) continue;
      const genreIds = item.genre_ids || [];
      // Exclude News (10763), Talk (10767), Soap (10766)
      const isTalkOrNews = genreIds.includes(10763) || genreIds.includes(10767);
      const hasImages = Boolean(item.poster_path && item.backdrop_path);
      const hasRating = (item.vote_count || 0) >= 20;

      if (!isTalkOrNews && hasImages && hasRating) {
        tvMap.set(item.id, item);
      }
    }

    // Sort TV shows by blended rating & popularity
    const sortedTvCandidates = Array.from(tvMap.values()).sort((a, b) => {
      const scoreA = (a.popularity || 0) + (a.vote_average || 0) * 120;
      const scoreB = (b.popularity || 0) + (b.vote_average || 0) * 120;
      return scoreB - scoreA;
    });

    const trendingTvItems: Omit<CatalogItem, "created_at" | "updated_at">[] = sortedTvCandidates.map(
      (raw, idx) => normalizeTMDBItem(raw, "trending_tv", idx + 1)
    );

    // --- CATEGORY E: Upcoming (Dynamic Future Releases) ---
    writeStructuredLog(
      logFileName,
      `Step 2E: Processing Upcoming Movies (${todayStr} - ${nextYearEndStr})...`
    );
    const upcomingPool = [
      ...(feeds.discover_upcoming || []),
      ...(feeds.upcoming || []),
      ...(feeds.priority_marquee_movies || []),
    ];
    const upcomingMap = new Map<number, TMDBRawItem>();
    for (const item of upcomingPool) {
      const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
      const d = item.release_date || item.first_air_date || "";
      if (item.id && isMovie && item.poster_path && d >= todayStr && d <= nextYearEndStr && !upcomingMap.has(item.id)) {
        upcomingMap.set(item.id, item);
      }
    }
    // If fewer than 20 found, allow future items from upcoming feed
    if (upcomingMap.size < 20) {
      for (const item of feeds.upcoming || []) {
        const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
        const d = item.release_date || item.first_air_date || "";
        if (item.id && isMovie && item.poster_path && d >= todayStr && !upcomingMap.has(item.id)) {
          upcomingMap.set(item.id, item);
        }
      }
    }

    const upcomingSorted = Array.from(upcomingMap.values()).sort((a, b) => {
      const scoreA = (a.popularity || 0) + ((a.vote_count || 0) >= 10 ? (a.vote_average || 0) * 50 : 0);
      const scoreB = (b.popularity || 0) + ((b.vote_count || 0) >= 10 ? (b.vote_average || 0) * 50 : 0);
      if (scoreB !== scoreA) return scoreB - scoreA;
      const dateA = a.release_date || "";
      const dateB = b.release_date || "";
      return dateA.localeCompare(dateB);
    });
    const upcomingItems: Omit<CatalogItem, "created_at" | "updated_at">[] =
      upcomingSorted.slice(0, 80).map((raw, idx) => normalizeTMDBItem(raw, "upcoming", idx + 1));

    // --- CATEGORY F: Top Rated ---
    // From /movie/top_rated and /tv/top_rated combined
    writeStructuredLog(logFileName, "Step 2F: Processing Top Rated Movies & Series...");
    const topRatedCombined = [
      ...(feeds.top_rated_movies || []),
      ...(feeds.top_rated_tv || []),
    ];
    const topRatedMap = new Map<number, TMDBRawItem>();
    for (const item of topRatedCombined) {
      if (item.id && !topRatedMap.has(item.id)) {
        topRatedMap.set(item.id, item);
      }
    }
    const topRatedSorted = Array.from(topRatedMap.values()).sort(
      (a, b) => (b.vote_average || 0) - (a.vote_average || 0)
    );
    const topRatedItems: Omit<CatalogItem, "created_at" | "updated_at">[] =
      topRatedSorted.map((raw) => normalizeTMDBItem(raw, "top_rated"));

    // --- CATEGORY G: Trending Movies ---
    // Pure Movies from TMDB's daily trending feed (/trending/movie/day), sorted by popularity
    writeStructuredLog(logFileName, "Step 2G: Processing Trending Movies...");
    const trendingMovieMap = new Map<number, TMDBRawItem>();
    for (const item of feeds.trending_movies || []) {
      const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
      if (item.id && isMovie && !trendingMovieMap.has(item.id)) {
        trendingMovieMap.set(item.id, item);
      }
    }
    const trendingMoviesItems: Omit<CatalogItem, "created_at" | "updated_at">[] = Array.from(
      trendingMovieMap.values()
    ).map((raw) => normalizeTMDBItem(raw, "trending_movies"));

    // Optional local image download
    if (options.downloadImages) {
      writeStructuredLog(logFileName, "Downloading posters locally to public/catalog/...");
      await downloadImagesLocally([
        ...featuredWithLogos,
        ...top10Items,
        ...nowPlayingItems,
        ...trendingTvItems,
        ...upcomingItems,
        ...topRatedItems,
        ...trendingMoviesItems,
      ]);
    }

    // -------------------------------------------------------------------------
    // STEP 3: Transactional Execution (Rebuild vs. Soft-Delete Upsert)
    // -------------------------------------------------------------------------
    writeStructuredLog(logFileName, "Step 3: Committing transactional database changes...");

    // Rebuild Categories (daily rank shifts)
    stats.categories.featured = transaction.rebuildCategory("featured", featuredWithLogos);
    stats.categories.top10 = transaction.rebuildCategory("top10", top10Items);
    stats.categories.now_playing = transaction.rebuildCategory("now_playing", nowPlayingItems);
    stats.categories.trending_tv = transaction.rebuildCategory("trending_tv", trendingTvItems);
    stats.categories.trending_movies = transaction.rebuildCategory("trending_movies", trendingMoviesItems);

    // Upsert Categories with Soft-Delete (prunes dropped items)
    stats.categories.upcoming = transaction.upsertWithSoftDelete("upcoming", upcomingItems);
    stats.categories.top_rated = transaction.upsertWithSoftDelete("top_rated", topRatedItems);

    // Dry-run check: if dryRun is requested, rollback without modifying disk
    if (options.dryRun) {
      transaction.rollback();
      writeStructuredLog(logFileName, "[Dry Run] Transaction rolled back safely without writing to disk.");
    } else {
      transaction.commit();
      writeStructuredLog(logFileName, "✓ Transaction committed successfully to database.");
    }

    // Calculate totals
    for (const summary of Object.values(stats.categories)) {
      stats.total_added += summary.added;
      stats.total_updated += summary.updated;
      stats.total_removed += summary.removed;
    }

    stats.status = stats.error_messages.length > 0 ? "partial" : "success";
  } catch (err: any) {
    transaction.rollback();
    stats.status = "failed";
    stats.error_messages.push(`FATAL TRANSACTION ERROR: ${err.message}`);
    writeStructuredLog(
      logFileName,
      `FATAL: Transaction rolled back due to error: ${err.message}`
    );

    // Send failure alerts immediately
    await sendFailureAlert(err, stats);
    throw err;
  } finally {
    stats.completed_at = new Date().toISOString();
    stats.duration_ms = Date.now() - startTime;

    writeStructuredLog(
      logFileName,
      `FINISH: Sync finished with status "${stats.status}" in ${(stats.duration_ms / 1000).toFixed(2)}s.`
    );
    writeStructuredLog(
      logFileName,
      `SUMMARY: Added=${stats.total_added}, Updated=${stats.total_updated}, Removed=${stats.total_removed}`
    );
    for (const [cat, summary] of Object.entries(stats.categories)) {
      writeStructuredLog(
        logFileName,
        `  - ${cat}: Mode=${summary.mode}, Added=${summary.added}, Updated=${summary.updated}, Removed=${summary.removed}, Active=${summary.total_active}`
      );
    }
    writeStructuredLog(
      logFileName,
      "===========================================================\n"
    );

    // Persist to sync history
    saveSyncHistoryLog(stats);
  }

  return stats;
}
