const express = require('express');
const rateLimit = require('express-rate-limit');
const Redis = require('ioredis');
const logger = require('../logger');
const { loadCraftingCatalog, getRecipe, ingredientIds } = require('../services/craftingCatalog');
const profitabilityHistory = require('../services/profitabilityHistory');

module.exports = function() {
  const router = express.Router();

  // Simple mapping for known region hosts
  const REGION_HOSTS = {
    west: 'https://west.albion-online-data.com',
    europe: 'https://europe.albion-online-data.com',
    east: 'https://east.albion-online-data.com',
    default: 'https://europe.albion-online-data.com'
  };

  const EXCLUDED_PROFITABILITY_ITEMS = new Set([
    'FISTSOFAVALON',
    'DREADSTORMMONARCH',
    'FORCEPULSEBRACERS',
    'BEDROCKMACE',
    'MYSTICOWL'
  ]);

  function profitabilityItemName(item) {
    return item.name
      .replace(/^(Adept|Expert|Master|Grandmaster|Elder)'s\s+/i, '')
      .replace(/[^a-z0-9]/gi, '')
      .toUpperCase();
  }

  // Basic in-memory cache (Map) with TTL handling (fallback)
  const cache = new Map(); // key -> { expires: timestamp, data }
  const DEFAULT_TTL_SECONDS = Number(process.env.ALBION_CACHE_TTL) || 60; // 60s cache by default
  const configuredProfitabilityTtl = Number(process.env.ALBION_PROFITABILITY_PRICE_CACHE_TTL_SECONDS);
  const PROFITABILITY_PRICE_CACHE_TTL_SECONDS = Number.isFinite(configuredProfitabilityTtl) && configuredProfitabilityTtl > 0
    ? Math.min(configuredProfitabilityTtl, 86400)
    : 10800;
  const MAX_CACHE_ENTRIES = 2000;

  // Redis client (optional). Use REDIS_URL env var if provided.
  let redis = null;
  const REDIS_URL = process.env.REDIS_URL || process.env.REDIS_URI || null;
  if (REDIS_URL) {
    try {
      redis = new Redis(REDIS_URL);
      redis.on('error', (err) => logger.warn('Redis error: %s', err && err.message));
    } catch (err) {
      logger.warn('Failed to initialize Redis client, falling back to in-memory cache: %s', err && err.message);
      redis = null;
    }
  }

  function makeCacheKey(region, item, params) {
    // params should be a plain object; we stringify sorted keys for stability
    const keys = Object.keys(params || {}).sort();
    const parts = keys.map(k => `${k}=${params[k]}`);
    return `${region}::${item}::${parts.join('&')}`;
  }

  function getFromCache(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expires) {
      cache.delete(key);
      return null;
    }
    return entry.data;
  }

  function setCache(key, data, ttlSeconds = DEFAULT_TTL_SECONDS) {
    // simple eviction if too many entries
    if (cache.size > MAX_CACHE_ENTRIES) {
      // remove oldest (not optimal, but acceptable for small cache)
      const firstKey = cache.keys().next().value;
      if (firstKey) cache.delete(firstKey);
    }
    cache.set(key, { expires: Date.now() + ttlSeconds * 1000, data });
  }

  // Redis helpers (async). Use Redis when available; otherwise operate on in-memory cache.
  async function redisGet(key) {
    if (!redis) return null;
    try {
      const val = await redis.get(key);
      if (!val) return null;
      return JSON.parse(val);
    } catch (err) {
      logger.warn('Redis get error: %s', err && err.message);
      return null;
    }
  }

  async function redisSet(key, data, ttlSeconds = DEFAULT_TTL_SECONDS) {
    if (!redis) return false;
    try {
      await redis.set(key, JSON.stringify(data), 'EX', Math.max(5, Math.min(ttlSeconds, 86400)));
      return true;
    } catch (err) {
      logger.warn('Redis set error: %s', err && err.message);
      return false;
    }
  }

  // Unified cache access: try Redis first (if configured), fall back to memory cache
  async function getCached(key) {
    if (redis) {
      const r = await redisGet(key);
      if (r != null) return r;
    }
    return getFromCache(key);
  }

  async function setCached(key, data, ttlSeconds = DEFAULT_TTL_SECONDS) {
    // attempt redis set (best-effort), then update in-memory cache
    if (redis) {
      await redisSet(key, data, ttlSeconds).catch(() => {});
    }
    setCache(key, data, ttlSeconds);
  }

  // per-route rate limiter to protect upstream APIs and your server
  const proxyLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 60, // max 60 requests per minute per IP (increased for better UX)
    message: { error: 'Too many proxy requests, please slow down' },
    standardHeaders: true,
    legacyHeaders: false
  });

  // small retry helper for transient upstream failures
  async function fetchWithRetry(url, opts = {}, retries = 2, backoff = 300) {
    try {
      const resp = await fetch(url, opts);
      if (!resp.ok && retries > 0 && (resp.status >= 500 || resp.status === 429)) {
        // transient, retry
        await new Promise(r => setTimeout(r, backoff));
        return fetchWithRetry(url, opts, retries - 1, backoff * 2);
      }
      return resp;
    } catch (err) {
      if (retries > 0) {
        await new Promise(r => setTimeout(r, backoff));
        return fetchWithRetry(url, opts, retries - 1, backoff * 2);
      }
      throw err;
    }
  }

  // validate simple item id format (uppercase, numbers, underscores, dashes, colons, @)
  const ITEM_ID_RE = /^[A-Z0-9_:\-@]{2,120}$/;

  // Category-based lookup for the Profitability tab. The browser sends only
  // category/tier choices; the server derives and batches enchanted item IDs.
  router.get('/profitability/category', proxyLimiter, async (req, res) => {
    try {
      const { category, region = 'europe', tiers: rawTiers = 'T4,T5,T6,T7,T8' } = req.query;
      if (!REGION_HOSTS[region]) {
        return res.status(400).json({ error: 'Invalid region. Supported: west, europe, east', code: 'INVALID_REGION' });
      }
      if (typeof category !== 'string' || !category.trim()) {
        return res.status(400).json({ error: 'Choose a category.', code: 'MISSING_CATEGORY' });
      }

      const tiers = [...new Set(String(rawTiers).split(',').map((tier) => tier.trim().toUpperCase()))];
      if (!tiers.length || tiers.some((tier) => !/^T[4-8]$/.test(tier))) {
        return res.status(400).json({ error: 'Tiers must be selected from T4 to T8.', code: 'INVALID_TIERS' });
      }

      const { gearItems, recipes, mappings } = loadCraftingCatalog();
      const categoryItems = gearItems.filter((item) => item.category === category && tiers.includes(item.tier));
      if (!categoryItems.length) {
        return res.status(404).json({ error: 'No craftable items found for this category and tier selection.', code: 'NO_ITEMS' });
      }

      const itemsWithRecipes = categoryItems
        .map((item) => ({ ...item, recipe: getRecipe(item.id, recipes) }))
        .filter((item) => item.recipe);
      const excludedMounts = itemsWithRecipes.filter((item) => item.category === 'Mount' && item.recipe.ingredients.some((ingredient) =>
        /\b(horse|ox)\b/i.test(ingredient.name) && !ingredientIds(ingredient.name, item.tier.slice(1), mappings).length
      ));
      const excludedItems = itemsWithRecipes.filter((item) =>
        EXCLUDED_PROFITABILITY_ITEMS.has(profitabilityItemName(item))
      );
      const products = itemsWithRecipes
        // Dragonslayer gear is newly added and its market ingredient IDs are
        // not available yet, so keep those products out of profitability scans.
        // Mount recipes that depend on unmapped horse/ox components are also excluded.
        .filter((item) => !/dragonslayer/i.test(item.name) && !excludedMounts.includes(item) && !excludedItems.includes(item))
        .flatMap((item) => [1, 2, 3].map((enchantment) => ({
          ...item,
          enchantment,
          marketId: `${item.id}@${enchantment}`,
          ingredients: item.recipe.ingredients.map((ingredient) => ({
            name: ingredient.name,
            quantity: ingredient.qty,
            ids: ingredientIds(ingredient.name, item.tier.slice(1), mappings)
          }))
        })));
      const host = REGION_HOSTS[region];
      async function fetchPriceMap(itemIds, qualities) {
        const ids = [...new Set(itemIds.filter((id) => id && ITEM_ID_RE.test(id)))];
        const params = { qualities };
        const cacheKeys = new Map(ids.map((id) => [id, makeCacheKey(region, id, params)]));
        const result = new Map();
        const missing = [];
        let cachedItems = 0;
        for (const id of ids) {
          const cached = await getCached(cacheKeys.get(id));
          if (cached !== null) {
            result.set(id, cached);
            cachedItems += 1;
          } else missing.push(id);
        }

        const groups = [];
        let group = [];
        for (const id of missing) {
          const candidate = [...group, id];
          const query = new URLSearchParams(params).toString();
          const url = `${host}/api/v2/stats/prices/${candidate.map(encodeURIComponent).join(',')}.json?${query}`;
          if (url.length > 4000 && group.length) {
            groups.push(group);
            group = [id];
          } else if (url.length > 4000) throw Object.assign(new Error('A single item request exceeds the upstream URL limit.'), { status: 400, code: 'URL_TOO_LONG' });
          else group = candidate;
        }
        if (group.length) groups.push(group);

        for (const idGroup of groups) {
          const query = new URLSearchParams(params).toString();
          const url = `${host}/api/v2/stats/prices/${idGroup.map(encodeURIComponent).join(',')}.json?${query}`;
          const response = await fetchWithRetry(url, { method: 'GET', headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
          if (!response.ok) {
            const body = await response.text();
            throw Object.assign(new Error(body.slice(0, 200)), {
              status: response.status,
              code: response.status === 429 ? 'RATE_LIMITED' : 'API_ERROR',
              retryAfter: response.headers.get('retry-after') || '60'
            });
          }
          const records = await response.json();
          if (!Array.isArray(records)) throw Object.assign(new Error('Invalid response from Albion API'), { status: 502, code: 'INVALID_RESPONSE_FORMAT' });
          // This fetch helper is scoped to /profitability/category; save only
          // data fetched by the Profitability tab as Neon price snapshots.
          await profitabilityHistory.savePriceSnapshots(region, records);
          for (const id of idGroup) result.set(id, []);
          for (const record of records) {
            const id = record.item_id || record.item_type_id;
            if (result.has(id)) result.get(id).push(record);
          }
          for (const id of idGroup) await setCached(cacheKeys.get(id), result.get(id), PROFITABILITY_PRICE_CACHE_TTL_SECONDS);
        }
        return { records: result, cachedItems, batches: groups.length };
      }

      const productPrices = await fetchPriceMap(products.map((item) => item.marketId), '2,3');
      const materialIds = products.flatMap((item) => item.ingredients.flatMap((ingredient) => ingredient.ids));
      const ingredientPrices = await fetchPriceMap(materialIds, '1');
      const marketIds = products.map((item) => item.marketId);
      let historySummaries = new Map();
      try {
        await profitabilityHistory.syncHistoryItems(region, marketIds);
        historySummaries = await profitabilityHistory.getHistorySummaries(region, marketIds);
      } catch (historyError) {
        logger.warn('Could not load Albion profitability sales history: %s', historyError.message);
      }

      return res.json({
        region,
        category,
        tiers,
        enchantments: [1, 2, 3],
        qualities: [2, 3],
        rules: {
          historyDays: profitabilityHistory.RULES.historyDays,
          historySyncHours: profitabilityHistory.RULES.historySyncHours,
          minimumDailySales: profitabilityHistory.RULES.minimumDailySales,
          maxPriceToHistoryRatio: profitabilityHistory.RULES.maxPriceToHistoryRatio,
          maxPriceAgeHours: profitabilityHistory.RULES.priceFreshnessHours,
        },
        cachedItems: productPrices.cachedItems + ingredientPrices.cachedItems,
        requested: products.length + [...new Set(materialIds)].length,
        batches: productPrices.batches + ingredientPrices.batches,
        items: products.map((item) => ({
          ...item,
          recipe: undefined,
          records: (productPrices.records.get(item.marketId) || []).map((record) => ({
            ...record,
            history: historySummaries.get(`${item.marketId}|${record.city || record.location}|${Number(record.quality)}`) || null,
          })),
          ingredients: item.ingredients.map((ingredient) => ({
            ...ingredient,
            priceOptions: ingredient.ids.map((id) => ({ id, records: ingredientPrices.records.get(id) || [] }))
          }))
        })),
        excludedMounts: excludedMounts.map((item) => item.name),
        excludedItems: excludedItems.map((item) => item.name),
        unmappedIngredients: [...new Set(products.flatMap((item) => item.ingredients.filter((ingredient) => !ingredient.ids.length).map((ingredient) => ingredient.name)))]
      });
    } catch (err) {
      logger.error('Albion profitability category lookup error: %O', err);
      if (err.status) {
        return res.status(err.status).json({ error: err.code === 'RATE_LIMITED' ? 'Albion data is rate-limiting requests. Please retry later.' : err.message, code: err.code, retryAfter: err.retryAfter });
      }
      return res.status(500).json({ error: 'Could not load profitability market data.', code: 'PROFITABILITY_LOOKUP_FAILED' });
    }
  });

  // GET /prices?region=europe&item=T4_BAG&locations=Caerleon&qualities=1
  router.get('/prices', proxyLimiter, async (req, res) => {
    try {
      const { region = 'europe', item, ttl } = req.query;
      const other = { ...req.query };
      delete other.region; delete other.item; delete other.ttl;

      // Input validation
      if (!item) {
        return res.status(400).json({
          error: 'Missing required query parameter: item',
          code: 'MISSING_ITEM_PARAM'
        });
      }

      // validate item param
      if (typeof item !== 'string' || !ITEM_ID_RE.test(item)) {
        return res.status(400).json({
          error: 'Invalid item id format. Expected format like T4_BAG or T4_BAG@1 for enchanted items',
          code: 'INVALID_ITEM_FORMAT',
          provided: item
        });
      }

      // Validate region
      if (region && !REGION_HOSTS[region]) {
        return res.status(400).json({
          error: 'Invalid region. Supported: west, europe, east, default',
          code: 'INVALID_REGION',
          provided: region,
          supported: Object.keys(REGION_HOSTS)
        });
      }

      const resolvedRegion = (region && REGION_HOSTS[region]) ? region : 'europe';
      const host = REGION_HOSTS[resolvedRegion] || REGION_HOSTS.default;

      const params = new URLSearchParams(other || {});
      const path = `/api/v2/stats/prices/${encodeURIComponent(item)}.json`;
      const url = `${host}${path}${params.toString() ? '?' + params.toString() : ''}`;

      logger.info('Albion API Request: %s', url);

      const cacheKey = makeCacheKey(resolvedRegion, item, other);
      const cached = await getCached(cacheKey);
      if (cached) {
        logger.debug('Cache hit for %s', item);
        return res.json({ cached: true, data: cached, region: resolvedRegion });
      }

      // fetch with retries and better error handling
      const resp = await fetchWithRetry(url, { method: 'GET' });
      const contentType = resp.headers.get('content-type') || 'application/json';

      if (!resp.ok) {
        const text = await resp.text();
          logger.error('Albion API error %s: %s', resp.status, text.substring(0, 200));
        if (resp.status === 404) {
          return res.status(404).json({
            error: 'Item not found or no market data available',
            code: 'ITEM_NOT_FOUND',
            item: item,
            region: resolvedRegion
          });
        }

        if (resp.status === 429) {
          return res.status(429).json({
            error: 'Rate limit exceeded. Please try again later.',
            code: 'RATE_LIMITED',
            retryAfter: resp.headers.get('retry-after') || '60'
          });
        }

        return res.status(resp.status).json({
          error: 'Albion API error',
          code: 'API_ERROR',
          status: resp.status,
          message: text.substring(0, 200)
        });
      }

      const data = await resp.json();

      // Validate response data
      if (!Array.isArray(data)) {
        logger.error('Invalid API response format: %s', typeof data);
        return res.status(502).json({
          error: 'Invalid response from Albion API',
          code: 'INVALID_RESPONSE_FORMAT'
        });
      }

      // cache response body (data) for ttl seconds if numeric ttl provided or default
      const ttlSeconds = Number(ttl) > 0 ? Math.min(Math.max(Number(ttl), 5), 3600) : DEFAULT_TTL_SECONDS;
      await setCached(cacheKey, data, ttlSeconds);

      logger.info('Successfully fetched %d price records for %s', data.length, item);
      res.json({
        cached: false,
        data,
        region: resolvedRegion,
        count: data.length
      });

    } catch (err) {
      logger.error('Albion proxy error: %O', err);

      // Handle specific error types
      if (err.name === 'AbortError') {
        return res.status(408).json({
          error: 'Request timeout',
          code: 'TIMEOUT'
        });
      }

      if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') {
        return res.status(503).json({
          error: 'Albion API service unavailable',
          code: 'SERVICE_UNAVAILABLE'
        });
      }

      res.status(500).json({
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
        message: err.message
      });
    }
  });

  // Backend batch lookup for scheduled scans. The user-facing market lookup
  // remains single-item; this endpoint batches IDs into AODP calls internally.
  router.get('/prices/batch', proxyLimiter, async (req, res) => {
    try {
      const { region = 'europe', items: rawItems, ttl } = req.query;
      if (typeof rawItems !== 'string' || !rawItems.trim()) {
        return res.status(400).json({ error: 'Missing required query parameter: items', code: 'MISSING_ITEMS_PARAM' });
      }

      const items = [...new Set(rawItems.split(',').map((item) => item.trim()).filter(Boolean))];
      if (!items.length || items.length > 500 || items.some((item) => !ITEM_ID_RE.test(item))) {
        return res.status(400).json({
          error: 'Provide 1–500 valid comma-separated item IDs.',
          code: 'INVALID_ITEMS',
          maxItems: 500
        });
      }
      if (!REGION_HOSTS[region]) {
        return res.status(400).json({ error: 'Invalid region. Supported: west, europe, east, default', code: 'INVALID_REGION' });
      }

      const resolvedRegion = region;
      const host = REGION_HOSTS[resolvedRegion];
      const other = { ...req.query };
      delete other.region; delete other.items; delete other.ttl;
      const params = new URLSearchParams(other);
      const ttlSeconds = Number(ttl) > 0 ? Math.min(Math.max(Number(ttl), 5), 3600) : DEFAULT_TTL_SECONDS;
      const cacheKeys = new Map(items.map((item) => [item, makeCacheKey(resolvedRegion, item, other)]));
      const recordsByItem = new Map();
      const missing = [];
      let cachedItems = 0;

      for (const item of items) {
        const cached = await getCached(cacheKeys.get(item));
        if (cached !== null) {
          recordsByItem.set(item, cached);
          cachedItems += 1;
        } else {
          missing.push(item);
        }
      }

      // Keep every upstream URL below AODP's 4,096-character limit.
      const groups = [];
      let group = [];
      for (const item of missing) {
        const candidate = [...group, item];
        const pathItems = candidate.map(encodeURIComponent).join(',');
        const query = params.toString();
        const url = `${host}/api/v2/stats/prices/${pathItems}.json${query ? `?${query}` : ''}`;
        if (url.length > 4000 && group.length) {
          groups.push(group);
          group = [item];
        } else if (url.length > 4000) {
          return res.status(400).json({ error: 'Query parameters make a single-item request too long.', code: 'URL_TOO_LONG' });
        } else {
          group = candidate;
        }
      }
      if (group.length) groups.push(group);

      for (const itemGroup of groups) {
        const pathItems = itemGroup.map(encodeURIComponent).join(',');
        const query = params.toString();
        const url = `${host}/api/v2/stats/prices/${pathItems}.json${query ? `?${query}` : ''}`;
        const resp = await fetchWithRetry(url, {
          method: 'GET',
          headers: { 'Accept-Encoding': 'gzip, deflate, br' }
        });
        if (!resp.ok) {
          const body = await resp.text();
          if (resp.status === 429) {
            return res.status(429).json({
              error: 'Rate limit exceeded. Please try again later.',
              code: 'RATE_LIMITED',
              retryAfter: resp.headers.get('retry-after') || '60'
            });
          }
          return res.status(resp.status).json({ error: 'Albion API error', code: 'API_ERROR', status: resp.status, message: body.slice(0, 200) });
        }

        const data = await resp.json();
        if (!Array.isArray(data)) {
          return res.status(502).json({ error: 'Invalid response from Albion API', code: 'INVALID_RESPONSE_FORMAT' });
        }
        for (const item of itemGroup) recordsByItem.set(item, []);
        for (const record of data) {
          const itemId = record.item_id || record.item_type_id;
          if (recordsByItem.has(itemId)) recordsByItem.get(itemId).push(record);
        }
        for (const item of itemGroup) {
          await setCached(cacheKeys.get(item), recordsByItem.get(item), ttlSeconds);
        }
      }

      const data = items.flatMap((item) => recordsByItem.get(item) || []);
      const results = items.map((item) => ({ item, count: (recordsByItem.get(item) || []).length }));
      return res.json({
        cached: missing.length === 0,
        region: resolvedRegion,
        requested: items.length,
        cachedItems,
        batches: groups.length,
        count: data.length,
        results,
        data
      });
    } catch (err) {
      logger.error('Albion batch price proxy error: %O', err);
      return res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR', message: err.message });
    }
  });

  // GET /items/search?q=fiber&limit=10&tier=4 - Search for items by name (tier-aware)
  router.get('/items/search', proxyLimiter, async (req, res) => {
    try {
      let { q: query, limit = 10, tier } = req.query;

      if (!query || typeof query !== 'string' || query.length < 2) {
        return res.status(400).json({ error: 'Query parameter "q" must be at least 2 characters' });
      }



      const cacheKey = `item_search_${query.toLowerCase()}_${limit}`;
      const cached = await getCached(cacheKey);
      if (cached) {
        return res.json({ cached: true, items: cached });
      }

      // Try AlbionDB API first (item references)
      let items = [];

      try {
        const albionDbUrl = `https://api.albiondb.com/v1/items/search?q=${encodeURIComponent(query)}&limit=${limit}`;
        const resp = await fetchWithRetry(albionDbUrl, { method: 'GET' });

          if (resp.ok) {
            const data = await resp.json();
            if (Array.isArray(data)) {
              let apiItems = data.map(item => ({
                id: item.UniqueName,
                name: item.LocalizedNames ? item.LocalizedNames['EN-US'] || item.Name : item.Name,
                tier: item.Tier,
                category: item.Category
              }));

              // Filter API results by tier if specified
              if (tier) {
                apiItems = apiItems.filter(item => item.tier == tier);
              }

              items = apiItems;
            }
          }
        } catch (err) {
          logger.warn('AlbionDB search failed, trying fallback: %s', err.message);
        }

        // Fallback: Use data dumps API if AlbionDB fails
        if (items.length === 0) {
          try {
            // Try the data dumps API for items
            const dataDumpUrl = `https://www.albion-online-data.com/api/v2/stats/items/${encodeURIComponent(query)}*.json`;
            const resp = await fetchWithRetry(dataDumpUrl, { method: 'GET' });

            if (resp.ok) {
              const data = await resp.json();
              if (Array.isArray(data)) {
                // Extract unique item names and format them
                const uniqueItems = new Map();
                data.forEach(item => {
                  if (item.item_id && !uniqueItems.has(item.item_id)) {
                    uniqueItems.set(item.item_id, {
                      id: item.item_id,
                      name: item.item_id.replace(/_/g, ' ').replace(/T(\d+)/, 'Tier $1'),
                      tier: item.item_id.match(/T(\d+)/)?.[1] || 'Unknown',
                      category: 'Unknown'
                    });
                  }
                });
                let itemsArray = Array.from(uniqueItems.values());

                // Filter data dumps results by tier if specified
                if (tier) {
                  itemsArray = itemsArray.filter(item => item.tier == tier);
                }

                items = itemsArray.slice(0, limit);
              }
            }
          } catch (err) {
            logger.warn('Data dumps search fallback failed: %s', err.message);
          }
        }

      // Final fallback: return empty array if all APIs fail
      // (users will see "no results" message)

    // Cache for 1 hour (3600 seconds)
    await setCached(cacheKey, items, 3600);

    res.json({ cached: false, items });
    } catch (err) {
      logger.error('Item search error: %O', err);
      res.status(500).json({ error: 'Search error', message: err.message });
    }
  });

  // GET /gameinfo/events - Official Albion GameInfo API
  router.get(/^\/gameinfo\/(.+)/, proxyLimiter, async (req, res) => {
    try {
      const endpoint = req.params[0]; // Everything after /gameinfo/
      const queryParams = new URLSearchParams(req.query).toString();
      const url = `https://gameinfo.albiononline.com/api/gameinfo/${endpoint}${queryParams ? '?' + queryParams : ''}`;

      logger.info('Official GameInfo API Request: %s', url);

      const cacheKey = `gameinfo_${endpoint}_${queryParams}`;
      const cached = await getCached(cacheKey);
      if (cached) {
        return res.json({ cached: true, ...cached });
      }

      const resp = await fetchWithRetry(url, { method: 'GET' });

      if (!resp.ok) {
        const text = await resp.text();
        logger.error('GameInfo API error %s: %s', resp.status, text.substring(0, 200));
        return res.status(resp.status).json({
          error: 'Official GameInfo API error',
          code: 'GAMEINFO_API_ERROR',
          status: resp.status,
          message: text.substring(0, 200)
        });
      }

      const data = await resp.json();
      await setCached(cacheKey, data, DEFAULT_TTL_SECONDS * 2); // Cache longer for official API

      res.json({ cached: false, ...data });
    } catch (err) {
      logger.error('GameInfo API error: %O', err);
      res.status(500).json({
        error: 'Official GameInfo API error',
        code: 'GAMEINFO_INTERNAL_ERROR',
        message: err.message
      });
    }
  });

  // GET /dumps/:filename - Data dumps API integration
  router.get(/^\/dumps\/(.+)/, proxyLimiter, async (req, res) => {
    try {
      const filename = req.params[0]; // Everything after /dumps/
      const url = `https://www.albion-online-data.com/api/dumps/${filename}`;

      logger.info('Data Dumps API Request: %s', url);

      const cacheKey = `dump_${filename}`;
      const cached = await getCached(cacheKey);
      if (cached) {
        return res.json({ cached: true, data: cached });
      }

      const resp = await fetchWithRetry(url, { method: 'GET' });

      if (!resp.ok) {
        const text = await resp.text();
        logger.error('Data dumps API error %s: %s', resp.status, text.substring(0, 200));
        return res.status(resp.status).json({
          error: 'Data dumps API error',
          code: 'DUMPS_API_ERROR',
          status: resp.status,
          message: text.substring(0, 200)
        });
      }

      const data = await resp.json();

      // Cache dumps for longer since they don't change often
      await setCached(cacheKey, data, DEFAULT_TTL_SECONDS * 10);

      res.json({ cached: false, data });
    } catch (err) {
      logger.error('Data dumps API error: %O', err);
      res.status(500).json({
        error: 'Data dumps API error',
        code: 'DUMPS_INTERNAL_ERROR',
        message: err.message
      });
    }
  });

  // GET /validate/:itemId - Item ID validation endpoint
  router.get('/validate/:itemId', async (req, res) => {
    try {
      const { itemId } = req.params;

      if (!itemId || typeof itemId !== 'string') {
        return res.status(400).json({
          error: 'Invalid item ID',
          code: 'INVALID_ITEM_ID'
        });
      }

      // Check format
      const isValidFormat = ITEM_ID_RE.test(itemId);

      // Check if it exists in our known items (basic check)
      const knownPrefixes = ['T2_', 'T3_', 'T4_', 'T5_', 'T6_', 'T7_', 'T8_'];
      const hasKnownPrefix = knownPrefixes.some(prefix => itemId.startsWith(prefix));

      const result = {
        itemId,
        validFormat: isValidFormat,
        hasKnownPrefix,
        likelyValid: isValidFormat && hasKnownPrefix
      };

      // Try to fetch from API to verify it exists
      if (result.likelyValid) {
        try {
          const testUrl = `${REGION_HOSTS.default}/api/v2/stats/prices/${encodeURIComponent(itemId)}.json?locations=Caerleon`;
          const resp = await fetch(testUrl, { method: 'HEAD' }); // Just check if it exists
          result.exists = resp.ok;
        } catch (err) {
          result.exists = false;
        }
      }

      res.json(result);
    } catch (err) {
      logger.error('Item validation error: %O', err);
      res.status(500).json({
        error: 'Validation error',
        code: 'VALIDATION_ERROR',
        message: err.message
      });
    }
  });

  return router;
};
