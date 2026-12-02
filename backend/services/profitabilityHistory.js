const db = require('../db');
const logger = require('../logger');

const REGION_HOSTS = {
  west: 'https://west.albion-online-data.com',
  europe: 'https://europe.albion-online-data.com',
  east: 'https://east.albion-online-data.com',
};

const positiveNumber = (name, fallback, ceiling = Number.MAX_SAFE_INTEGER) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.min(value, ceiling) : fallback;
};

const RULES = Object.freeze({
  historyDays: positiveNumber('ALBION_PROFITABILITY_HISTORY_DAYS', 7, 30),
  historySyncHours: positiveNumber('ALBION_PROFITABILITY_HISTORY_SYNC_HOURS', 24, 168),
  priceFreshnessHours: positiveNumber('ALBION_PROFITABILITY_MAX_PRICE_AGE_HOURS', 3, 24),
  minimumDailySales: positiveNumber('ALBION_PROFITABILITY_MIN_DAILY_SALES', 10, 1000000),
  maxPriceToHistoryRatio: positiveNumber('ALBION_PROFITABILITY_MAX_PRICE_RATIO', 1.25, 10),
});

const syncIntervalMs = RULES.historySyncHours * 60 * 60 * 1000;
let schemaPromise = null;
let scheduledRun = null;

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function dateForAodp(date) {
  return `${date.getMonth() + 1}-${date.getDate()}-${date.getFullYear()}`;
}

async function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS albion_profitability_market_data (
          region TEXT NOT NULL,
          item_id TEXT NOT NULL,
          city TEXT NOT NULL,
          quality INTEGER NOT NULL,
          data_kind TEXT NOT NULL,
          bucket_at TEXT NOT NULL,
          fetched_at TEXT NOT NULL,
          sell_price_min REAL,
          sell_price_min_date TEXT,
          buy_price_max REAL,
          buy_price_max_date TEXT,
          item_count REAL,
          avg_price REAL,
          PRIMARY KEY (region, item_id, city, quality, data_kind, bucket_at)
        )
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS albion_profitability_history_sync (
          region TEXT NOT NULL,
          item_id TEXT NOT NULL,
          last_synced_at TEXT NOT NULL,
          PRIMARY KEY (region, item_id)
        )
      `);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_albion_profit_history_lookup ON albion_profitability_market_data (region, item_id, data_kind, bucket_at)`);
    })().catch(error => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

function recordsToRows(region, records, dataKind, fetchedAt, bucketAtForSnapshot) {
  const rows = [];
  for (const record of records || []) {
    const itemId = record.item_id || record.item_type_id;
    const city = record.city || record.location;
    const quality = Number(record.quality);
    if (!itemId || !city || !Number.isInteger(quality)) continue;
    if (dataKind === 'snapshot') {
      rows.push([
        region, itemId, city, quality, dataKind, bucketAtForSnapshot, fetchedAt,
        Number(record.sell_price_min) || null, record.sell_price_min_date || null,
        Number(record.buy_price_max) || null, record.buy_price_max_date || null,
        null, null,
      ]);
      continue;
    }
    for (const point of record.data || []) {
      if (!point.timestamp) continue;
      rows.push([
        region, itemId, city, quality, dataKind, String(point.timestamp), fetchedAt,
        null, null, null, null,
        Number(point.item_count) || 0, Number(point.avg_price) || null,
      ]);
    }
  }
  return rows;
}

async function upsertRows(rows) {
  if (!rows.length) return;
  const columns = ['region', 'item_id', 'city', 'quality', 'data_kind', 'bucket_at', 'fetched_at', 'sell_price_min', 'sell_price_min_date', 'buy_price_max', 'buy_price_max_date', 'item_count', 'avg_price'];
  const keys = columns.slice(0, 6);
  const updates = columns.slice(6).map(column => `${column} = excluded.${column}`).join(', ');
  // Keep parameter batches comfortably below PostgreSQL's bind parameter limit.
  for (let offset = 0; offset < rows.length; offset += 300) {
    const batch = rows.slice(offset, offset + 300);
    const values = [];
    const tuples = batch.map(row => `(${row.map(value => { values.push(value); return '?'; }).join(', ')})`);
    await db.query(
      `INSERT INTO albion_profitability_market_data (${columns.join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT (${keys.join(', ')}) DO UPDATE SET ${updates}`,
      values
    );
  }
}

async function savePriceSnapshots(region, records) {
  try {
    await ensureSchema();
    const fetchedAt = new Date().toISOString();
    const rows = recordsToRows(region, records, 'snapshot', fetchedAt, fetchedAt);
    await upsertRows(rows);
  } catch (error) {
    logger.warn('Could not store Albion profitability price snapshots: %s', error.message);
  }
}

function makeHistoryUrl(region, itemIds) {
  const host = REGION_HOSTS[region];
  const endDate = new Date();
  const startDate = new Date(endDate.getTime() - RULES.historyDays * 24 * 60 * 60 * 1000);
  const params = new URLSearchParams({
    'time-scale': '24',
    date: dateForAodp(startDate),
    end_date: dateForAodp(endDate),
    qualities: '2,3',
  });
  return `${host}/api/v2/stats/history/${itemIds.map(encodeURIComponent).join(',')}.json?${params}`;
}

function groupIdsByUrl(region, itemIds) {
  const groups = [];
  let group = [];
  for (const itemId of itemIds) {
    const candidate = [...group, itemId];
    if (makeHistoryUrl(region, candidate).length > 4000 && group.length) {
      groups.push(group);
      group = [itemId];
    } else if (makeHistoryUrl(region, candidate).length > 4000) {
      logger.warn('Skipping Albion history ID that exceeds the upstream URL limit: %s', itemId);
    } else {
      group = candidate;
    }
  }
  if (group.length) groups.push(group);
  return groups;
}

async function fetchHistory(url) {
  let delay = 500;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (response.ok) {
        const payload = await response.json();
        if (!Array.isArray(payload)) throw new Error('Albion history response was not a list.');
        return payload;
      }
      if (response.status !== 429 && response.status < 500) throw new Error(`Albion history request failed with HTTP ${response.status}.`);
      if (attempt === 2) throw new Error(`Albion history request failed with HTTP ${response.status}.`);
      const retryAfter = Number(response.headers.get('retry-after'));
      await wait(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30000) : delay);
    } catch (error) {
      if (attempt === 2) throw error;
      await wait(delay);
    }
    delay *= 2;
  }
  return [];
}

async function syncHistoryItems(region, rawItemIds) {
  const itemIds = [...new Set(rawItemIds.filter(Boolean))];
  if (!REGION_HOSTS[region] || !itemIds.length) return 0;
  if (itemIds.length > 500) {
    let synced = 0;
    for (let offset = 0; offset < itemIds.length; offset += 500) {
      synced += await syncHistoryItems(region, itemIds.slice(offset, offset + 500));
    }
    return synced;
  }
  await ensureSchema();

  const placeholders = itemIds.map(() => '?').join(', ');
  const syncResult = await db.query(
    `SELECT item_id, last_synced_at FROM albion_profitability_history_sync WHERE region = ? AND item_id IN (${placeholders})`,
    [region, ...itemIds]
  );
  const lastSynced = new Map((syncResult.rows || []).map(row => [row.item_id, Date.parse(row.last_synced_at) || 0]));
  const freshnessCutoff = Date.now() - syncIntervalMs;
  const staleIds = itemIds.filter(itemId => !lastSynced.has(itemId) || lastSynced.get(itemId) < freshnessCutoff);
  if (!staleIds.length) return 0;

  let synced = 0;
  const groups = groupIdsByUrl(region, staleIds);
  for (let index = 0; index < groups.length; index += 1) {
    if (index) await wait(800);
    const group = groups[index];
    try {
      const records = await fetchHistory(makeHistoryUrl(region, group));
      const fetchedAt = new Date().toISOString();
      await upsertRows(recordsToRows(region, records, 'history', fetchedAt));
      const values = [];
      const tuples = group.map(itemId => { values.push(region, itemId, fetchedAt); return '(?, ?, ?)'; });
      await db.query(
        `INSERT INTO albion_profitability_history_sync (region, item_id, last_synced_at) VALUES ${tuples.join(', ')} ON CONFLICT (region, item_id) DO UPDATE SET last_synced_at = excluded.last_synced_at`,
        values
      );
      synced += group.length;
    } catch (error) {
      logger.warn('Albion profitability history sync failed for %s (%s IDs): %s', region, group.length, error.message);
    }
  }
  return synced;
}

async function getHistorySummaries(region, itemIds) {
  await ensureSchema();
  const ids = [...new Set(itemIds.filter(Boolean))];
  const summaries = new Map();
  if (!ids.length) return summaries;
  const now = Date.now();
  const start = now - RULES.historyDays * 24 * 60 * 60 * 1000;
  for (let offset = 0; offset < ids.length; offset += 500) {
    const group = ids.slice(offset, offset + 500);
    const placeholders = group.map(() => '?').join(', ');
    const result = await db.query(
      `SELECT item_id, city, quality, bucket_at, item_count, avg_price FROM albion_profitability_market_data WHERE region = ? AND data_kind = 'history' AND item_id IN (${placeholders}) AND bucket_at >= ?`,
      [region, ...group, new Date(start).toISOString()]
    );
    const buckets = new Map();
    for (const row of result.rows || []) {
      const timestamp = Date.parse(row.bucket_at);
      if (!Number.isFinite(timestamp) || timestamp < start || timestamp > now + 24 * 60 * 60 * 1000) continue;
      const key = `${row.item_id}|${row.city}|${Number(row.quality)}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(row);
    }
    for (const [key, points] of buckets) {
      const sales = points.reduce((sum, point) => sum + (Number(point.item_count) || 0), 0);
      const priced = points.filter(point => Number(point.avg_price) > 0);
      const weightedPrice = priced.reduce((sum, point) => sum + Number(point.avg_price) * (Number(point.item_count) || 1), 0);
      const weight = priced.reduce((sum, point) => sum + (Number(point.item_count) || 1), 0);
      summaries.set(key, {
        averageDailySales: sales / RULES.historyDays,
        averagePrice: weight ? weightedPrice / weight : 0,
        dataDays: points.length,
      });
    }
  }
  return summaries;
}

async function refreshTrackedHistory() {
  if (scheduledRun) return scheduledRun;
  scheduledRun = (async () => {
    await ensureSchema();
    const result = await db.query('SELECT region, item_id FROM albion_profitability_history_sync');
    const byRegion = new Map();
    for (const row of result.rows || []) {
      if (!byRegion.has(row.region)) byRegion.set(row.region, []);
      byRegion.get(row.region).push(row.item_id);
    }
    for (const [region, itemIds] of byRegion) {
      await syncHistoryItems(region, itemIds);
    }
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    await db.query('DELETE FROM albion_profitability_market_data WHERE bucket_at < ?', [cutoff]);
    logger.info('Finished scheduled Albion profitability history refresh for %s tracked items.', [...byRegion.values()].reduce((sum, ids) => sum + ids.length, 0));
  })().catch(error => {
    logger.warn('Scheduled Albion profitability history refresh failed: %s', error.message);
  }).finally(() => {
    scheduledRun = null;
  });
  return scheduledRun;
}

function startScheduler() {
  const initialDelay = setTimeout(() => { refreshTrackedHistory(); }, 45000);
  initialDelay.unref?.();
  const interval = setInterval(() => { refreshTrackedHistory(); }, syncIntervalMs);
  interval.unref?.();
  return () => { clearTimeout(initialDelay); clearInterval(interval); };
}

module.exports = {
  RULES,
  ensureSchema,
  savePriceSnapshots,
  syncHistoryItems,
  getHistorySummaries,
  refreshTrackedHistory,
  startScheduler,
};
