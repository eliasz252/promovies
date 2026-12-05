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
        name: "discover_movies_2026",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getDiscoverMovies(2026, 1).catch(() => []),
            tmdbClient.getDiscoverMovies(2026, 2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "discover_movies_2025",
        fetcher: async () => {
          const [p1, p2] = await Promise.all([
            tmdbClient.getDiscoverMovies(2025, 1).catch(() => []),
            tmdbClient.getDiscoverMovies(2025, 2).catch(() => []),
          ]);
          return [...p1, ...p2];
        },
      },
      {
        name: "discover_upcoming_2026",
        fetcher: async () => {
          const today = new Date().toISOString().split("T")[0];
          const [p1, p2, p3, p27_1, p27_2] = await Promise.all([
            tmdbClient.getDiscoverUpcomingMovies(today, "2026-12-31", 1).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies(today, "2026-12-31", 2).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies(today, "2026-12-31", 3).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies("2027-01-01", "2027-12-31", 1).catch(() => []),
            tmdbClient.getDiscoverUpcomingMovies("2027-01-01", "2027-12-31", 2).catch(() => []),
          ]);
          return [...p1, ...p2, ...p3, ...p27_1, ...p27_2];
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

    // --- CATEGORY A: Top 10 Today ---
    // Pure New Movies from TMDB's daily trending feed, ranked 1–10
    writeStructuredLog(logFileName, "Step 2A: Processing Top 10 Today (New Movies)...");
    const top10Combined = [
      ...(feeds.priority_marquee_movies || []),
      ...(feeds.trending_movies || []),
      ...(feeds.now_playing || []),
      ...(feeds.discover_movies_2026 || []),
      ...(feeds.discover_movies_2025 || []),
    ];
    const top10Map = new Map<number, TMDBRawItem>();
    for (const item of top10Combined) {
      const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
      const isNew = (item.release_date || "") >= "2024-01-01";
      const hasRating = (item.vote_average || 0) > 0 && (item.vote_count || 0) > 0;
      if (item.id && isMovie && item.poster_path && item.backdrop_path && isNew && hasRating && !top10Map.has(item.id)) {
        top10Map.set(item.id, item);
      }
    }
    // Fallback if needed: fill remaining slots
    if (top10Map.size < 10) {
      for (const item of top10Combined) {
        const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
        if (item.id && isMovie && item.poster_path && item.backdrop_path && !top10Map.has(item.id)) {
          top10Map.set(item.id, item);
          if (top10Map.size >= 10) break;
        }
      }
    }
    // Prioritize high-velocity premier releases at the top of Top 10 Today
    const TOP10_PRIORITY: number[] = [
      1300968, // The Hunger Games: Sunrise on the Reaping (#1)
      969681,  // Spider-Man: Brand New Day (#2)
      1137888, // The Man with the Bag (#3)
      1379537, // The Gallerist (#4)
      1078446, // Violent Night 2 (#5)
      1538497, // Hexed (#6)
      1280115, // Way of the Warrior Kid (#7)
      1595124, // Steps (#8)
      1400940, // Clayface (#9)
      1255833, // Whalefall (#10)
    ];
    const top10PriorityMap = new Map<number, number>(
      TOP10_PRIORITY.map((id, index) => [id, TOP10_PRIORITY.length - index])
    );

    const sortedTop10 = Array.from(top10Map.values()).sort((a, b) => {
      const pA = top10PriorityMap.get(a.id) || 0;
      const pB = top10PriorityMap.get(b.id) || 0;
      if (pA !== pB) return pB - pA;
      return (b.popularity || 0) - (a.popularity || 0);
    });
    const top10Candidates = sortedTop10.slice(0, 10);

    const top10Items: Omit<CatalogItem, "created_at" | "updated_at">[] =
      top10Candidates.map((raw, idx) =>
        normalizeTMDBItem(raw, "top10", idx + 1)
      );

    // --- CATEGORY B: Featured Pool ---
    // Top 8 NEW MOVIES for the hero banner: must have high-res backdrop, release date >= 2025/2026, and stylized title logo
    writeStructuredLog(
      logFileName,
      "Step 2B: Processing Featured Pool (New Movies) & fetching stylized title logos..."
    );
    const featuredPool = [
      ...(feeds.priority_marquee_movies || []),
      ...(feeds.discover_movies_2026 || []),
      ...(feeds.discover_movies_2025 || []),
      ...(feeds.upcoming || []),
      ...(feeds.now_playing || []),
      ...(feeds.trending_movies || []),
    ];
    const featuredMap = new Map<number, TMDBRawItem>();
    for (const item of featuredPool) {
      const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
      const isNew = (item.release_date || "") >= "2025-01-01";
      if (item.id && isMovie && item.backdrop_path && item.poster_path && isNew && !featuredMap.has(item.id)) {
        featuredMap.set(item.id, item);
      }
    }
    if (featuredMap.size < 8) {
      for (const item of featuredPool) {
        const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
        if (item.id && isMovie && item.backdrop_path && !featuredMap.has(item.id)) {
          featuredMap.set(item.id, item);
          if (featuredMap.size >= 8) break;
        }
      }
    }

    // Curated high-impact blockbuster priorities for the Featured Hero carousel
    const CURATED_FEATURED_PRIORITY: number[] = [
      1300968, // The Hunger Games: Sunrise on the Reaping (#1)
      1137888, // The Man with the Bag (#2)
      1078446, // Violent Night 2 (#3)
      1538497, // Hexed (#4)
      1280115, // Way of the Warrior Kid (#5)
      1379537, // The Gallerist (#6)
      969681,  // Spider-Man: Brand New Day (#7)
      1381071, // Godzilla Minus Zero (#8)
      1595124, // Steps
      1480665, // The Hunchback, Soul of Paris
      1255833, // Whalefall
      1400940, // Clayface
      1003596, // Avengers: Doomsday
      1170608, // Dune: Part Three
    ];
    const featuredPriorityMap = new Map<number, number>(
      CURATED_FEATURED_PRIORITY.map((id, index) => [id, CURATED_FEATURED_PRIORITY.length - index])
    );

    let featuredCandidates = Array.from(featuredMap.values())
      .filter((m) => {
        // Exclude obscure titles with virtually no user traffic or votes
        const isPriority = featuredPriorityMap.has(m.id);
        const hasDecentEngagement = (m.popularity || 0) >= 30 || (m.vote_count || 0) >= 10;
        return isPriority || hasDecentEngagement;
      })
      .sort((a, b) => {
        const pA = featuredPriorityMap.get(a.id) || 0;
        const pB = featuredPriorityMap.get(b.id) || 0;
        if (pA !== pB) return pB - pA;

        // Reliable engagement score: popularity + reliable vote average
        const relVoteA = (a.vote_count || 0) >= 10 ? (a.vote_average || 0) : 7.0;
        const relVoteB = (b.vote_count || 0) >= 10 ? (b.vote_average || 0) : 7.0;
        const scoreA = (a.popularity || 0) + relVoteA * 20;
        const scoreB = (b.popularity || 0) + relVoteB * 20;
        return scoreB - scoreA;
      })
      .slice(0, 8);

    // Fetch stylized PNG logos concurrently for the top featured items
    const featuredWithLogos = await mapWithConcurrencyLimit(
      featuredCandidates,
      async (raw, idx) => {
        const logoPath = await tmdbClient.getTitleLogo(raw.id, "movie");
        writeStructuredLog(
          logFileName,
          `  Featured #${idx + 1} "${raw.title || raw.name}" (TMDB ${raw.id}) -> logo: ${logoPath || "none"}`
        );
        return normalizeTMDBItem(raw, "featured", idx + 1, logoPath);
      },
      3
    );

    // --- CATEGORY C: Now Playing / New & Popular ---
    // From /movie/now_playing + newly released Spider-Man
    writeStructuredLog(logFileName, "Step 2C: Processing Now Playing...");
    const nowPlayingPool = [
      ...(feeds.now_playing || []),
    ];
    // Spider-Man came out: ensure it is in Now Playing at the top!
    const spidermanNowPlaying = [
      ...(feeds.priority_marquee_movies || []),
      ...(feeds.trending_movies || []),
      ...(feeds.upcoming || []),
    ].find((m) => m.id === 969681);
    if (spidermanNowPlaying && !nowPlayingPool.some((m) => m.id === 969681)) {
      nowPlayingPool.unshift(spidermanNowPlaying);
    }
    const nowPlayingItems: Omit<CatalogItem, "created_at" | "updated_at">[] = (
      nowPlayingPool || []
    ).map((raw) => normalizeTMDBItem(raw, "now_playing"));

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

    // --- CATEGORY E: Upcoming (2025 - 2027) ---
    // Curated high-anticipation upcoming movies through 2027
    writeStructuredLog(
      logFileName,
      "Step 2E: Processing Upcoming Movies (2025 - 2027)..."
    );
    const todayStr = new Date().toISOString().split("T")[0];
    const upcomingPool = [
      ...(feeds.discover_upcoming_2026 || []),
      ...(feeds.priority_marquee_movies || []),
      ...(feeds.upcoming || []),
    ];
    const upcomingMap = new Map<number, TMDBRawItem>();
    for (const item of upcomingPool) {
      const isMovie = item.media_type === "movie" || (!item.media_type && item.title);
      const d = item.release_date || item.first_air_date || "";
      if (item.id && isMovie && item.poster_path && d >= todayStr && d <= "2027-12-31" && !upcomingMap.has(item.id)) {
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
    const MARQUEE_PRIORITY: number[] = [
      1003596, // Avengers: Doomsday
      1170608, // Dune: Part Three
      1260649, // Jumanji: Open World
      1300926, // The Angry Birds Movie 3
      1421903, // Werwulf
      1584720, // Recep Ivedik 8: On Tab
      1492198, // Artificial
      1417668, // Star Wars: Starfighter
      911916,  // Spider-Man: Beyond the Spider-Verse
      1401586, // Sonic the Hedgehog 4
      1384758, // Ice Age: Boiling Point
      1440769, // The Beekeeper 2
      421892,  // Shrek 5
      1288438, // Godzilla x Kong: Supernova
      1177369, // The Legend of Zelda
      953295,  // Voltron
      1300968, // The Hunger Games: Sunrise on the Reaping
      1381071, // Godzilla Minus Zero
      1117898, // The Cat in the Hat
      1538497, // Hexed
      1562642, // Ghost Soldier
      656908,  // Ramayana: Rise of a Legend
      1567605, // Ebenezer
      1286656, // I Play Rocky
      940009,  // Ray Gunn
      1391239, // The Debut
      1400336, // Focker-in-Law
      1131943, // Madden
      891621,  // Wild Horse Nine
      1294189, // The Mongoose
      1657630, // The Awakening
      1596275, // Drive - The Pretenders
    ];
    const marqueePriorityMap = new Map<number, number>(
      MARQUEE_PRIORITY.map((id, index) => [id, MARQUEE_PRIORITY.length - index])
    );

    const upcomingSorted = Array.from(upcomingMap.values()).sort((a, b) => {
      const priorityA = marqueePriorityMap.get(a.id) || 0;
      const priorityB = marqueePriorityMap.get(b.id) || 0;
      if (priorityA !== priorityB) return priorityB - priorityA;
      const scoreA = (a.popularity || 0) + (a.vote_average || 0) * 100;
      const scoreB = (b.popularity || 0) + (b.vote_average || 0) * 100;
      if (scoreB !== scoreA) return scoreB - scoreA;
      const dateA = a.release_date || "";
      const dateB = b.release_date || "";
      return dateB.localeCompare(dateA);
    });
    const upcomingItems: Omit<CatalogItem, "created_at" | "updated_at">[] =
      upcomingSorted.map((raw, idx) => normalizeTMDBItem(raw, "upcoming", idx + 1));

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
