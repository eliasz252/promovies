import fs from "fs";
import os from "os";
import path from "path";
import {
  CatalogCategory,
  CatalogItem,
  CategorySyncSummary,
  SyncStats,
} from "./catalogTypes";

const DATA_DIR = path.join(process.cwd(), "data");
const TMP_DATA_DIR = path.join(os.tmpdir(), "promovies-data");
const CATALOG_FILE = path.join(DATA_DIR, "synced-catalog.json");
const TMP_CATALOG_FILE = path.join(TMP_DATA_DIR, "synced-catalog.json");
const SYNC_LOGS_FILE = path.join(DATA_DIR, "sync-history.json");
const TMP_SYNC_LOGS_FILE = path.join(TMP_DATA_DIR, "sync-history.json");
const LOGS_DIR = path.join(process.cwd(), "logs");

let memoryCatalog: CatalogItem[] | null = null;
let memoryLastSyncTime: number | null = null;
let memoryHistory: SyncStats[] | null = null;

function ensureDirectory(dirPath: string) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function isTmpNewer(primaryPath: string, tmpPath: string): boolean {
  const hasPrimary = fs.existsSync(primaryPath);
  const hasTmp = fs.existsSync(/*turbopackIgnore: true*/ tmpPath);
  if (hasPrimary && hasTmp) {
    return (
      fs.statSync(/*turbopackIgnore: true*/ tmpPath).mtimeMs >
      fs.statSync(primaryPath).mtimeMs
    );
  }
  return hasTmp;
}

/**
 * Reads all catalog items from memory or the newest storage file
 */
export function getAllCatalogItems(): CatalogItem[] {
  if (memoryCatalog) {
    return memoryCatalog;
  }
  try {
    let raw = "";
    if (isTmpNewer(CATALOG_FILE, TMP_CATALOG_FILE)) {
      raw = fs.readFileSync(/*turbopackIgnore: true*/ TMP_CATALOG_FILE, "utf-8");
    } else if (fs.existsSync(CATALOG_FILE)) {
      raw = fs.readFileSync(CATALOG_FILE, "utf-8");
    } else {
      return [];
    }
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw) as CatalogItem[];
    memoryCatalog = parsed;
    return parsed;
  } catch (err) {
    console.error("[CatalogStore] Error reading synced-catalog.json:", err);
    return [];
  }
}

/**
 * Returns the epoch timestamp in ms of the last successful sync, or null if never synced
 */
export function getLastSyncTime(): number | null {
  if (memoryLastSyncTime !== null) {
    return memoryLastSyncTime;
  }
  try {
    let rawHistory = "";
    if (isTmpNewer(SYNC_LOGS_FILE, TMP_SYNC_LOGS_FILE)) {
      rawHistory = fs.readFileSync(/*turbopackIgnore: true*/ TMP_SYNC_LOGS_FILE, "utf-8");
    } else if (fs.existsSync(SYNC_LOGS_FILE)) {
      rawHistory = fs.readFileSync(SYNC_LOGS_FILE, "utf-8");
    }
    if (rawHistory.trim()) {
      const history = JSON.parse(rawHistory);
      if (Array.isArray(history) && history.length > 0 && history[0].completed_at) {
        const t = new Date(history[0].completed_at).getTime();
        if (!isNaN(t)) {
          memoryLastSyncTime = t;
          return t;
        }
      }
    }
    if (isTmpNewer(CATALOG_FILE, TMP_CATALOG_FILE)) {
      return fs.statSync(/*turbopackIgnore: true*/ TMP_CATALOG_FILE).mtimeMs;
    }
    if (fs.existsSync(CATALOG_FILE)) {
      return fs.statSync(CATALOG_FILE).mtimeMs;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Query catalog items by category with sorting
 */
export function getCatalogByCategory(
  category: CatalogCategory,
  activeOnly = true,
  limit?: number
): CatalogItem[] {
  const items = getAllCatalogItems().filter((item) => {
    if (item.category !== category) return false;
    if (activeOnly && !item.is_active) return false;
    return true;
  });

  // Sort: Items with rank first (1 to N), then by vote_average descending
  items.sort((a, b) => {
    if (a.rank !== null && b.rank !== null) return a.rank - b.rank;
    if (a.rank !== null) return -1;
    if (b.rank !== null) return 1;
    return (b.vote_average || 0) - (a.vote_average || 0);
  });

  return limit ? items.slice(0, limit) : items;
}

/**
 * Structured logger to file
 */
export function writeStructuredLog(logFileName: string, message: string) {
  try {
    ensureDirectory(LOGS_DIR);
    const logPath = path.join(LOGS_DIR, logFileName);
    const timestamp = new Date().toISOString();
    fs.appendFileSync(logPath, `[${timestamp}] ${message}\n`, "utf-8");
  } catch {
    // Ignore on read-only serverless filesystems (e.g. Vercel)
  }
}

/**
 * Production Transactional Storage Manager
 * Ensures that sync execution is all-or-nothing (atomic).
 */
export class CatalogTransaction {
  private workingItems: CatalogItem[];
  private isCommitted = false;
  private isRolledBack = false;

  constructor() {
    // Clone existing state into isolated transaction buffer
    this.workingItems = JSON.parse(JSON.stringify(getAllCatalogItems()));
  }

  /**
   * Fully rebuilds a category: deletes previous rows of this category and inserts new ones.
   * Used for: featured, top10, now_playing, trending_tv
   */
  public rebuildCategory(
    category: CatalogCategory,
    newItems: Omit<CatalogItem, "created_at" | "updated_at">[]
  ): CategorySyncSummary {
    const now = new Date().toISOString();

    // Count previous items in this category
    const previousCount = this.workingItems.filter(
      (i) => i.category === category
    ).length;

    // Remove old items of this category
    this.workingItems = this.workingItems.filter((i) => i.category !== category);

    // Insert new items
    const insertedItems: CatalogItem[] = newItems.map((item) => ({
      ...item,
      category,
      is_active: true,
      created_at: now,
      updated_at: now,
    }));

    this.workingItems.push(...insertedItems);

    return {
      category,
      mode: "rebuild",
      added: insertedItems.length,
      updated: 0,
      removed: previousCount,
      total_active: insertedItems.length,
    };
  }

  /**
   * Upserts incoming items by (tmdb_id, category) and soft-deletes dropped items.
   * Used for: upcoming, top_rated
   */
  public upsertWithSoftDelete(
    category: CatalogCategory,
    incomingItems: Omit<CatalogItem, "created_at" | "updated_at">[]
  ): CategorySyncSummary {
    const now = new Date().toISOString();
    const incomingMap = new Map<number, Omit<CatalogItem, "created_at" | "updated_at">>();
    for (const item of incomingItems) {
      incomingMap.set(item.tmdb_id, item);
    }

    let added = 0;
    let updated = 0;
    let removed = 0;

    // 1. Process existing items for this category
    for (let i = 0; i < this.workingItems.length; i++) {
      const item = this.workingItems[i];
      if (item.category !== category) continue;

      if (incomingMap.has(item.tmdb_id)) {
        // Item is still in the incoming feed -> Update attributes and ensure active
        const fresh = incomingMap.get(item.tmdb_id)!;
        this.workingItems[i] = {
          ...item,
          ...fresh,
          is_active: true,
          updated_at: now,
        };
        updated++;
        incomingMap.delete(item.tmdb_id); // Handled
      } else {
        // Item dropped out of the feed -> Soft-delete
        if (item.is_active) {
          this.workingItems[i].is_active = false;
          this.workingItems[i].updated_at = now;
          removed++;
        }
      }
    }

    // 2. Add brand-new items that didn't exist in the database
    for (const fresh of incomingMap.values()) {
      this.workingItems.push({
        ...fresh,
        category,
        is_active: true,
        created_at: now,
        updated_at: now,
      });
      added++;
    }

    const totalActive = this.workingItems.filter(
      (i) => i.category === category && i.is_active
    ).length;

    return {
      category,
      mode: "upsert_with_soft_delete",
      added,
      updated,
      removed,
      total_active: totalActive,
    };
  }

  /**
   * Atomically commits transaction to disk (with serverless /tmp + memory fallback)
   */
  public commit(): void {
    if (this.isCommitted || this.isRolledBack) return;

    const payload = JSON.stringify(this.workingItems, null, 2);
    memoryCatalog = this.workingItems;
    memoryLastSyncTime = Date.now();

    const writeAtomic = (dir: string, targetFile: string) => {
      ensureDirectory(dir);
      const tempFile = path.join(
        dir,
        `synced-catalog.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
      );
      try {
        fs.writeFileSync(tempFile, payload, "utf-8");
        fs.renameSync(tempFile, targetFile);
      } catch (err) {
        if (fs.existsSync(tempFile)) {
          try {
            fs.unlinkSync(tempFile);
          } catch {
            // Ignore cleanup failure
          }
        }
        throw err;
      }
    };

    try {
      writeAtomic(DATA_DIR, CATALOG_FILE);
      this.isCommitted = true;
    } catch (primaryErr: any) {
      // On read-only serverless hosts (Vercel), fall back cleanly to /tmp + memory
      try {
        writeAtomic(TMP_DATA_DIR, TMP_CATALOG_FILE);
        this.isCommitted = true;
      } catch {
        console.warn(
          "[CatalogStore] Read-only filesystem; using in-memory catalog cache:",
          primaryErr?.code || primaryErr?.message
        );
        this.isCommitted = true;
      }
    }
  }

  /**
   * Discards the working state on error
   */
  public rollback(): void {
    this.isRolledBack = true;
  }
}

/**
 * Saves a structured sync execution log to history
 */
export function saveSyncHistoryLog(stats: SyncStats): void {
  try {
    let history: SyncStats[] = memoryHistory ? [...memoryHistory] : [];
    if (history.length === 0) {
      let raw = "";
      if (isTmpNewer(SYNC_LOGS_FILE, TMP_SYNC_LOGS_FILE)) {
        raw = fs.readFileSync(/*turbopackIgnore: true*/ TMP_SYNC_LOGS_FILE, "utf-8");
      } else if (fs.existsSync(SYNC_LOGS_FILE)) {
        raw = fs.readFileSync(SYNC_LOGS_FILE, "utf-8");
      }
      if (raw.trim()) history = JSON.parse(raw);
    }

    history.unshift(stats);
    if (history.length > 50) history = history.slice(0, 50); // Keep last 50 runs
    memoryHistory = history;
    if (stats.completed_at) {
      const parsedTime = new Date(stats.completed_at).getTime();
      if (!isNaN(parsedTime)) memoryLastSyncTime = parsedTime;
    }

    const payload = JSON.stringify(history, null, 2);
    try {
      ensureDirectory(DATA_DIR);
      const tempFile = path.join(DATA_DIR, `sync-history.${Date.now()}.tmp`);
      fs.writeFileSync(tempFile, payload, "utf-8");
      fs.renameSync(tempFile, SYNC_LOGS_FILE);
    } catch {
      ensureDirectory(TMP_DATA_DIR);
      const tempFile = path.join(TMP_DATA_DIR, `sync-history.${Date.now()}.tmp`);
      fs.writeFileSync(tempFile, payload, "utf-8");
      fs.renameSync(tempFile, TMP_SYNC_LOGS_FILE);
    }
  } catch (err) {
    console.warn("[CatalogStore] Could not persist sync history to disk:", err);
  }
}
