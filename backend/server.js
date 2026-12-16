const express = require('express');
const cors = require('cors');
const path = require('path');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env'), quiet: true }); // Load env vars from project root .env without noisy tips
const Redis = require('ioredis');
const logger = require('./logger');

/*
=============================================================================
SERVER CONFIGURATION
=============================================================================
*/

// CREATE THE EXPRESS SERVER APPLICATION
const app = express();

const PORT = process.env.PORT || 3000;

const db = require('./db');

/*
=============================================================================
SECURITY MIDDLEWARE SETUP
=============================================================================
*/

const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // Limit each IP to 100 requests per windowMs
    message: {
        error: 'Too many requests, please try again later'
    }
});

// SECURITY HEADERS
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            styleSrc: [
                "'self'",
                "'unsafe-inline'",
                "https://fonts.googleapis.com"
            ],
            styleSrcElem: [
                "'self'",
                "'unsafe-inline'",
                "https://fonts.googleapis.com"
            ],
            fontSrc: [
                "'self'",
                "https://fonts.gstatic.com"
            ],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", "data:", "https:"],
            connectSrc: ["'self'", "https://cocproxy.royaleapi.dev"]
        }
    }
}));

// GZIP COMPRESSION - Reduce response sizes (60-80% smaller)
app.use(require('compression')());

// GENERAL MIDDLEWARE
// Accept the Cloudflare Pages frontend (and any additional comma-separated
// origins configured in CORS_ORIGIN). Requests without an Origin header, such
// as Render health checks, are allowed as well.
const allowedOrigins = (process.env.CORS_ORIGIN || 'https://attoria.pages.dev')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) {
            return callback(null, true);
        }
        return callback(new Error('Origin is not allowed by CORS'));
    },
    credentials: process.env.CORS_CREDENTIALS === 'true'
}));
app.use(express.json({ limit: '10mb' })); // Limit JSON payload size
// Serve static files BEFORE rate limiting to avoid blocking CSS/JS/images
// Serve files normally; root index.html is now the welcome page
app.use(express.static(path.join(__dirname, '../public')));
// Apply rate limiting to API routes only
app.use('/api', generalLimiter);

// CoC API configuration
const COC_PROXY_BASE_URL = 'https://cocproxy.royaleapi.dev/v1';
const COC_OFFICIAL_API_BASE_URL = 'https://api.clashofclans.com/v1';
const COC_API_KEY = process.env.COC_API_KEY;
const COC_RAID_CLAN_TAG = process.env.COC_RAID_CLAN_TAG?.trim() || null;
if (!COC_RAID_CLAN_TAG) {
    logger.warn('COC_RAID_CLAN_TAG is not configured; clan Raid Weekend data will not appear in events.');
}

// Redis client for caching CoC responses (optional). Uses REDIS_URL env var when present.
let redisClient = null;
const REDIS_URL = process.env.REDIS_URL || process.env.REDIS_URI || null;
if (REDIS_URL) {
    try {
        redisClient = new Redis(REDIS_URL);
        redisClient.on('error', (err) => logger.warn('Redis error: %s', err && err.message));
        logger.info('Redis client initialized for server-side caching');
    } catch (err) {
        logger.warn('Failed to initialize Redis client: %s', err && err.message);
        redisClient = null;
    }
}

const COC_CACHE_TTL = Number(process.env.COC_CACHE_TTL) || 60; // seconds

async function redisGet(key) {
    if (!redisClient) return null;
    try {
        const raw = await redisClient.get(key);
        if (!raw) return null;
        return JSON.parse(raw);
    } catch (err) {
        logger.warn('Redis get error: %s', err && err.message);
        return null;
    }
}

async function redisSet(key, value, ttlSeconds = COC_CACHE_TTL) {
    if (!redisClient) return false;
    try {
        await redisClient.set(key, JSON.stringify(value), 'EX', Math.max(5, Math.min(ttlSeconds, 86400)));
        return true;
    } catch (err) {
        logger.warn('Redis set error: %s', err && err.message);
        return false;
    }
}


// Helper function to make CoC API requests with our API key
async function fetchCoCAPI(endpoint, baseUrl = COC_PROXY_BASE_URL) {
    const key = baseUrl === COC_PROXY_BASE_URL
        ? `coc:${endpoint}`
        : `coc:${baseUrl}${endpoint}`;
    try {
        // try Redis cache first
        const cached = await redisGet(key);
        if (cached != null) return cached;

        const response = await fetch(`${baseUrl}${endpoint}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${COC_API_KEY}`,
                'Accept': 'application/json'
            }
        });

        if (!response.ok) {
            const errorBody = await response.json().catch(() => null);
            const detail = errorBody?.message || errorBody?.reason;
            throw new Error(
                `CoC API error: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ''}`
            );
        }

        const data = await response.json();
        // cache the successful response
        await redisSet(key, data).catch(() => {});
        return data;
    } catch (error) {
        logger.error('CoC API request failed: %O', error);
        throw error;
    }
}

// Routes
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'welcome.html'));
});

app.get('/api/health', async (req, res) => {
    try {
        const result = await db.query('SELECT 1 AS ok');
        res.json({
            status: 'ok',
            database: 'postgres',
            neonBranch: process.env.NEON_BRANCH || null,
            row: result.rows[0],
        });
    } catch (error) {
        logger.error('Health check failed: %O', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
});

// Get clan information by clan tag
app.get('/api/clan/:clanTag', async (req, res) => {
    try {
        const { clanTag } = req.params;
        const cleanTag = clanTag.replace('#', '');
        const encodedTag = encodeURIComponent(`#${cleanTag}`);
        
        const clanData = await fetchCoCAPI(`/clans/${encodedTag}`);
        res.json(clanData);
    } catch (error) {
        res.status(500).json({ 
            error: 'Failed to fetch clan data', 
            message: error.message 
        });
    }
});

// Get clan members
app.get('/api/clan/:clanTag/members', async (req, res) => {
    try {
        const { clanTag } = req.params;
        const cleanTag = clanTag.replace('#', '');
        const encodedTag = encodeURIComponent(`#${cleanTag}`);
        
        const clanData = await fetchCoCAPI(`/clans/${encodedTag}`);
        res.json({ members: clanData.memberList || [] });
    } catch (error) {
        res.status(500).json({ 
            error: 'Failed to fetch clan members', 
            message: error.message 
        });
    }
});

// Get clan war log
app.get('/api/clan/:clanTag/warlog', async (req, res) => {
    try {
        const { clanTag } = req.params;
        const cleanTag = clanTag.replace('#', '');
        const encodedTag = encodeURIComponent(`#${cleanTag}`);
        
        const warlogData = await fetchCoCAPI(`/clans/${encodedTag}/warlog`);
        res.json(warlogData);
    } catch (error) {
        res.status(500).json({ 
            error: 'Failed to fetch war log', 
            message: error.message 
        });
    }
});

// Get clan capital raids
app.get('/api/clan/:clanTag/capitalraidseasons', async (req, res) => {
    try {
        const { clanTag } = req.params;
        const { limit = 3 } = req.query;
        const cleanTag = clanTag.replace('#', '');
        const encodedTag = encodeURIComponent(`#${cleanTag}`);
        
        const capitalData = await fetchCoCAPI(`/clans/${encodedTag}/capitalraidseasons?limit=${limit}`);
        res.json(capitalData);
    } catch (error) {
        res.status(500).json({ 
            error: 'Failed to fetch clan capital data', 
            message: error.message 
        });
    }
});

// Get player information by player tag
app.get('/api/player/:playerTag', async (req, res) => {
    try {
        const { playerTag } = req.params;
        const cleanTag = playerTag.replace('#', '');
        const encodedTag = encodeURIComponent(`#${cleanTag}`);
        
        const playerData = await fetchCoCAPI(`/players/${encodedTag}`);
        res.json(playerData);
    } catch (error) {
        res.status(500).json({ 
            error: 'Failed to fetch player data', 
            message: error.message 
        });
    }
});

// Search clans by name
app.get('/api/clans/search', async (req, res) => {
    try {
        const { name, limit = 10, after } = req.query;
        if (!name) {
            return res.status(400).json({ error: 'Clan name is required' });
        }
        
        let url = `/clans?name=${encodeURIComponent(name)}&limit=${limit}`;
        if (after) {
            url += `&after=${encodeURIComponent(after)}`;
        }
        
        const searchData = await fetchCoCAPI(url);
        res.json(searchData);
    } catch (error) {
        res.status(500).json({ 
            error: 'Failed to search clans', 
            message: error.message 
        });
    }
});

// Get legend league leaderboard
app.get('/api/leagues/legend', async (req, res) => {
    try {
        const { locationId = 'global', limit = 200 } = req.query;
        
        const leaderboardData = await fetchCoCAPI(`/locations/${locationId}/rankings/players?limit=${limit}`);
        res.json(leaderboardData);
    } catch (error) {
        res.status(500).json({ 
            error: 'Failed to fetch legend league leaderboard', 
            message: error.message 
        });
    }
});

// Get locations for leaderboard dropdown
app.get('/api/locations', async (req, res) => {
    try {
        const locationsData = await fetchCoCAPI(`/locations`);
        
        // Filter out continents and keep only countries
        if (locationsData && locationsData.items) {
            const countries = locationsData.items.filter(location => {
                // Filter out continents by name (they're the first 7 items)
                const continentNames = ['International', 'Europe', 'North America', 'South America', 'Asia', 'Australia', 'Africa'];
                // Also filter out empty names
                return !continentNames.includes(location.name) && location.name.trim() !== '';
            });
            
            res.json({ 
                ...locationsData,
                items: countries 
            });
        } else {
            res.json(locationsData);
        }
    } catch (error) {
        res.status(500).json({ 
            error: 'Failed to fetch locations', 
            message: error.message 
        });
    }
});

function parseCocAPIDate(value) {
    if (typeof value !== 'string') return NaN;

    const compactTimestamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
    if (!compactTimestamp) return Date.parse(value);

    const [, year, month, day, hour, minute, second, milliseconds = '000'] = compactTimestamp;
    return Date.parse(
        `${year}-${month}-${day}T${hour}:${minute}:${second}.${milliseconds.padEnd(3, '0')}Z`
    );
}

async function getLatestClanCapitalRaidEvent() {
    if (!COC_RAID_CLAN_TAG) return null;

    const clanTag = COC_RAID_CLAN_TAG.replace(/^#/, '').toUpperCase();
    if (!/^[A-Z0-9-]{1,60}$/.test(clanTag)) {
        throw new Error('COC_RAID_CLAN_TAG must be a valid clan tag.');
    }

    const encodedTag = encodeURIComponent(`#${clanTag}`);
    const data = await fetchCoCAPI(
        `/clans/${encodedTag}/capitalraidseasons?limit=1`,
        COC_OFFICIAL_API_BASE_URL
    );
    const season = Array.isArray(data.items) ? data.items[0] : null;
    if (!season) return null;

    const startTime = parseCocAPIDate(season.startTime);
    const endTime = parseCocAPIDate(season.endTime);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
        throw new Error('Clash API returned invalid Clan Capital Raid dates.');
    }
    if (season.state !== 'ongoing' && season.state !== 'ended') {
        throw new Error('Clash API returned an invalid Clan Capital Raid status.');
    }
    if (![season.capitalTotalLoot, season.raidsCompleted, season.totalAttacks].every(Number.isFinite)) {
        throw new Error('Clash API returned invalid Clan Capital Raid results.');
    }

    const stateLabel = season.state === 'ongoing' ? 'is in progress' : 'has ended';
    return {
        id: `clan-capital-raid-${startTime}`,
        title: 'Clan Capital Raid Weekend',
        emoji: '',
        description: `The latest Raid Weekend ${stateLabel}: ${season.raidsCompleted} raids, ${season.totalAttacks} attacks, and ${season.capitalTotalLoot.toLocaleString()} Capital Gold.`,
        start_date: new Date(startTime).toISOString(),
        end_date: new Date(endTime).toISOString(),
        event_type: 'clan_capital',
        source: 'coc_api',
        priority: 2,
        raid_status: season.state,
        capital_total_loot: season.capitalTotalLoot,
        raids_completed: season.raidsCompleted,
        total_attacks: season.totalAttacks
    };
}

async function getOfficialCocEvents() {
    const season = await fetchCoCAPI('/goldpass/seasons/current', COC_OFFICIAL_API_BASE_URL);
    const now = Date.now();
    const startTime = parseCocAPIDate(season.startTime);
    const endTime = parseCocAPIDate(season.endTime);

    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
        throw new Error('Clash API returned invalid Gold Pass season dates.');
    }

    const events = [];
    if (endTime > now) {
        events.push({
            id: `gold-pass-${startTime}`,
            title: 'Gold Pass Season',
            emoji: '',
            description: 'Season dates provided by the Clash of Clans API.',
            start_date: new Date(startTime).toISOString(),
            end_date: new Date(endTime).toISOString(),
            event_type: 'gold_pass',
            source: 'coc_api',
            priority: 3
        });
    }

    const raidEvent = await getLatestClanCapitalRaidEvent();
    if (raidEvent) events.push(raidEvent);
    return events;
}

// Gold Pass dates are global; Raid Weekend dates are for the configured clan.
app.get('/api/coc-events', async (req, res) => {
    try {
        const events = await getOfficialCocEvents();
        res.json({ 
            events,
            sources: {
                api_events: events.length,
                total: events.length
            }
        });
        
    } catch (error) {
        logger.error('Error fetching CoC events: %O', error);
        res.status(500).json({ 
            error: 'Failed to fetch CoC events', 
            message: error.message 
        });
    }
});

/*
=============================================================================
EVENTS API ENDPOINTS - For news and events management
=============================================================================
*/

// GET current and upcoming Gold Pass seasons from the Clash API.
app.get('/api/events', async (req, res) => {
    try {
        const allEvents = await getOfficialCocEvents();
        
        // Add real-time status and countdown for events with dates
        const eventsWithStatus = allEvents.map(event => {
            const now = new Date();
            const startDate = event.start_date ? new Date(event.start_date) : null;
            const endDate = event.end_date ? new Date(event.end_date) : null;
            
            let status = event.raid_status === 'ended' ? 'ended' : 'active';
            let timeRemaining = null;
            
            if (event.raid_status !== 'ended' && startDate && endDate) {
                if (now < startDate) {
                    status = 'upcoming';
                    const diff = startDate - now;
                    timeRemaining = {
                        type: 'starts_in',
                        days: Math.floor(diff / (1000 * 60 * 60 * 24)),
                        hours: Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60)),
                        minutes: Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60))
                    };
                } else if (now > endDate) {
                    status = 'expired';
                } else {
                    status = 'active';
                    const diff = endDate - now;
                    timeRemaining = {
                        type: 'ends_in',
                        days: Math.floor(diff / (1000 * 60 * 60 * 24)),
                        hours: Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60)),
                        minutes: Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60))
                    };
                }
            }
            
            return {
                ...event,
                status,
                timeRemaining
            };
        });
        
        // Filter out expired events and sort by priority/date
        const activeEvents = eventsWithStatus
            .filter(event => event.status !== 'expired')
            .sort((a, b) => {
                // Sort by priority first (lower number = higher priority)
                if (a.priority !== b.priority) {
                    return (a.priority || 5) - (b.priority || 5);
                }
                // Then by created date (newer first)
                return new Date(b.created_at || 0) - new Date(a.created_at || 0);
            });
        
        res.json({ 
            events: activeEvents,
            meta: {
                total: activeEvents.length,
                active: activeEvents.filter(e => e.status === 'active').length,
                upcoming: activeEvents.filter(e => e.status === 'upcoming').length
            }
        });
        
    } catch (error) {
        logger.error('Error in events API: %O', error);
        res.status(502).json({
            error: 'Could not load official Clash of Clans event dates',
            message: error.message
        });
    }
});

/* Mount the Clash of Clans proxy routes at /api/proxy/coc - provides same-origin access
   to CoC endpoints with caching, validation and rate-limiting. */
app.use('/api/proxy/coc', require('./routes/cocProxy')({ fetchCoCAPI }));

 // Albion Data proxy - keeps frontend same-origin and avoids CSP/CORS problems
 app.use('/api/proxy/albion', require('./routes/albionProxy')());
 // Refresh profitability sales history from the backend while the server is running.
 require('./services/profitabilityHistory').startScheduler();

 // Official Albion GameInfo proxy for PvP player search and history.
 app.use('/api/proxy/albion-pvp', require('./routes/albionPvpProxy')());
 
 app.use('/api/refine', require('./routes/refine')());

// CoC API diagnostic endpoint
app.get('/api/coc-status', async (req, res) => {
    const status = {
        serverApiKey: !!COC_API_KEY,
        apiBaseUrl: COC_PROXY_BASE_URL,
        canAccessAPI: false,
        error: null
    };
    
    if (COC_API_KEY) {
        try {
            // Test our server's API key
            const testResponse = await fetch(`${COC_PROXY_BASE_URL}/locations`, {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${COC_API_KEY}`,
                    'Accept': 'application/json'
                }
            });
            
            status.canAccessAPI = testResponse.ok;
            status.serverResponseStatus = testResponse.status;
            
            if (!testResponse.ok) {
                status.error = `Server API key test failed: ${testResponse.status} ${testResponse.statusText}`;
            }
        } catch (error) {
            status.error = `Network error: ${error.message}`;
        }
    } else {
        status.error = 'No CoC API key configured on server';
    }
    
    res.json(status);
});

// Helper function to get local network IP
function getLocalNetworkIP() {
    const os = require('os');
    try {
        const interfaces = os.networkInterfaces();

        for (const name of Object.keys(interfaces)) {
            for (const networkInterface of interfaces[name] || []) {
                // Skip internal (loopback) and non-IPv4 addresses
                if (networkInterface.family === 'IPv4' && !networkInterface.internal) {
                    return networkInterface.address;
                }
            }
        }
    } catch (error) {
        logger.warn(`Could not inspect network interfaces; using localhost: ${error.message}`);
    }
    return 'localhost'; // Fallback
}

// Enhanced health check endpoint for load balancers
app.get('/health', (req, res) => {
    const health = {
        status: 'UP',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        environment: process.env.NODE_ENV || 'development',
        version: '1.0.0',
        checks: {
            database: db ? 'OK' : 'FAILED',
            redis: redisClient ? 'OK' : 'NOT CONFIGURED',
            apiKey: COC_API_KEY ? 'OK' : 'MISSING'
        }
    };
    res.status(200).json(health);
});

// Graceful shutdown handler
const server = app.listen(PORT, '0.0.0.0', () => {
    const localIP = getLocalNetworkIP();
    logger.info(`Server listening on http://localhost:${PORT}${localIP !== 'localhost' ? ` (LAN: http://${localIP}:${PORT})` : ''}`);
});

// Graceful shutdown on SIGTERM
process.on('SIGTERM', () => {
    logger.info('SIGTERM signal received: closing HTTP server');
    server.close(() => {
        logger.info('HTTP server closed');
        if (redisClient) {
            redisClient.quit(() => {
                logger.info('Redis client closed');
                process.exit(0);
            });
        } else {
            process.exit(0);
        }
    });
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
    logger.error('Uncaught Exception:', error);
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    const detail = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    logger.error('Unhandled Rejection: %s', detail);
    process.exit(1);
});
