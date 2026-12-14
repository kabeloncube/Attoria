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
const COC_API_KEY = process.env.COC_API_KEY;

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
async function fetchCoCAPI(endpoint) {
    const key = `coc:${endpoint}`;
    try {
        // try Redis cache first
        const cached = await redisGet(key);
        if (cached != null) return cached;

        const response = await fetch(`${COC_PROXY_BASE_URL}${endpoint}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${COC_API_KEY}`,
                'Accept': 'application/json'
            }
        });

        if (!response.ok) {
            throw new Error(`CoC API error: ${response.status} ${response.statusText}`);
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

// Generate realistic CoC event schedule
function generateRealisticEvents() {
    const now = new Date();
    const events = [];
    
    // CWL - First week of every month
    const nextCWL = new Date(now.getFullYear(), now.getMonth(), 1);
    if (nextCWL < now) {
        nextCWL.setMonth(nextCWL.getMonth() + 1);
    }
    const cwlEnd = new Date(nextCWL);
    cwlEnd.setDate(cwlEnd.getDate() + 8); // 8 days duration
    
    events.push({
        title: 'Clan War Leagues',
        emoji: '',
        description: 'Compete with clans worldwide in the ultimate league competition. Earn league medals and exclusive rewards! 8 days of intense clan warfare.',
        start_date: nextCWL.toISOString(),
        end_date: cwlEnd.toISOString(),
        event_type: 'cwl',
        source: 'generated',
        priority: 1,
        external_id: `cwl_${nextCWL.getFullYear()}_${nextCWL.getMonth() + 1}`
    });
    
    // Clan Games - Usually mid-month
    const nextClanGames = new Date(now.getFullYear(), now.getMonth(), 22);
    if (nextClanGames < now) {
        nextClanGames.setMonth(nextClanGames.getMonth() + 1);
    }
    const clanGamesEnd = new Date(nextClanGames);
    clanGamesEnd.setDate(clanGamesEnd.getDate() + 6); // 6 days duration
    
    events.push({
        title: 'Clan Games',
        emoji: '',
        description: 'Complete clan-based challenges together. Unlock tier rewards and strengthen your clan bonds! Work together to reach the final tier.',
        start_date: nextClanGames.toISOString(),
        end_date: clanGamesEnd.toISOString(),
        event_type: 'clan_games',
        source: 'generated',
        priority: 2,
        external_id: `clan_games_${nextClanGames.getFullYear()}_${nextClanGames.getMonth() + 1}`
    });
    
    // Gold Pass Season - Monthly
    const nextSeason = new Date(now.getFullYear(), now.getMonth(), 1);
    if (nextSeason < now) {
        nextSeason.setMonth(nextSeason.getMonth() + 1);
    }
    const seasonEnd = new Date(nextSeason);
    seasonEnd.setMonth(seasonEnd.getMonth() + 1);
    seasonEnd.setDate(0); // Last day of the month
    
    events.push({
        title: 'Gold Pass Season',
        emoji: '',
        description: 'Premium rewards and boosts available throughout the season. Complete challenges to unlock exclusive content and significant bonuses!',
        start_date: nextSeason.toISOString(),
        end_date: seasonEnd.toISOString(),
        event_type: 'gold_pass',
        source: 'generated',
        priority: 3,
        external_id: `gold_pass_${nextSeason.getFullYear()}_${nextSeason.getMonth() + 1}`
    });
    
    // Clan Capital Weekend - Every weekend
    const nextWeekend = new Date(now);
    const daysUntilFriday = (5 - now.getDay() + 7) % 7 || 7;
    nextWeekend.setDate(now.getDate() + daysUntilFriday);
    nextWeekend.setHours(8, 0, 0, 0); // Friday 8 AM
    
    const weekendEnd = new Date(nextWeekend);
    weekendEnd.setDate(weekendEnd.getDate() + 3); // Monday 8 AM
    weekendEnd.setHours(8, 0, 0, 0);
    
    events.push({
        title: 'Clan Capital Weekend',
        emoji: '',
        description: 'Raid Weekend is here! Attack other Clan Capitals and defend your own. Earn Capital Gold and glory for your clan!',
        start_date: nextWeekend.toISOString(),
        end_date: weekendEnd.toISOString(),
        event_type: 'clan_capital',
        source: 'generated',
        priority: 4,
        external_id: `capital_weekend_${Math.floor(nextWeekend.getTime() / 1000)}`
    });
    
    // Builder Base Event - Bi-weekly
    const nextBuilder = new Date(now);
    nextBuilder.setDate(now.getDate() + 3); // 3 days from now
    const builderEnd = new Date(nextBuilder);
    builderEnd.setDate(builderEnd.getDate() + 5); // 5 days duration
    
    events.push({
        title: 'Master Builder Event',
        emoji: '',
        description: 'Special challenges and bonuses for Builder Base! Complete objectives to earn exclusive Builder Base rewards and decorations.',
        start_date: nextBuilder.toISOString(),
        end_date: builderEnd.toISOString(),
        event_type: 'builder_base',
        source: 'generated',
        priority: 5,
        external_id: `builder_event_${Math.floor(nextBuilder.getTime() / 1000)}`
    });
    
    return events;
}

// Get real CoC events from official API
app.get('/api/coc-events', async (req, res) => {
    try {
        // Generate realistic events as primary source
        const generatedEvents = generateRealisticEvents();
        
        // Try to fetch events from CoC API as supplementary
        let cocEvents = [];
        try {
            const eventsData = await fetchCoCAPI('/events');
            if (eventsData && eventsData.items) {
                cocEvents = eventsData.items;
            }
        } catch (apiError) {
            logger.info('CoC Events API not available, using generated events: %s', apiError.message);
        }
        
        // Transform CoC API events to our format (if any)
        const transformedEvents = cocEvents.map(event => {
            const eventTypes = {
                'warBonus': { emoji: '', title: 'War Bonus Event', type: 'war' },
                'clanGames': { emoji: '', title: 'Clan Games', type: 'clan_games' },
                'seasonalChallenge': { emoji: '', title: 'Seasonal Challenge', type: 'seasonal' },
                'builderBase': { emoji: '', title: 'Builder Base Event', type: 'builder_base' },
                'goldRush': { emoji: '', title: 'Resource Event', type: 'general' }
            };
            
            const eventInfo = eventTypes[event.type] || { 
                emoji: '', 
                title: event.type.charAt(0).toUpperCase() + event.type.slice(1), 
                type: 'general' 
            };
            
            return {
                title: eventInfo.title,
                emoji: eventInfo.emoji,
                description: `${eventInfo.title} is currently active! ${event.description || 'Check in-game for details.'}`,
                start_date: event.startTime,
                end_date: event.endTime,
                event_type: eventInfo.type,
                source: 'coc_api',
                priority: 10,
                is_active: new Date() >= new Date(event.startTime) && new Date() <= new Date(event.endTime)
            };
        });
        
        // Merge generated events with events from the API
        const allEvents = [...generatedEvents, ...transformedEvents];
        
        // Sort by priority and start date
        allEvents.sort((a, b) => {
            if (a.priority !== b.priority) {
                return (a.priority || 999) - (b.priority || 999);
            }
            return new Date(a.start_date) - new Date(b.start_date);
        });
        
        res.json({ 
            events: allEvents,
            sources: {
                generated_events: generatedEvents.length,
                api_events: transformedEvents.length,
                total: allEvents.length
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

// GET ALL ACTIVE EVENTS (use generated events as primary source)
app.get('/api/events', async (req, res) => {
    try {
        // Generate realistic events as primary source
        const generatedEvents = generateRealisticEvents();
        logger.debug('Generated events count: %d', generatedEvents.length);
        if (generatedEvents.length > 0) {
            logger.debug('First generated event: %s %s', generatedEvents[0].title, generatedEvents[0].emoji);
        }
        
        // Try to get additional events from CoC API
        let cocEvents = [];
        try {
            const eventsData = await fetchCoCAPI('/events');
            if (eventsData && eventsData.items) {
                cocEvents = eventsData.items.map(event => {
                    const eventTypes = {
                        'warBonus': { emoji: '', title: 'War Bonus Event', type: 'war' },
                        'clanGames': { emoji: '', title: 'Clan Games', type: 'clan_games' },
                        'seasonalChallenge': { emoji: '', title: 'Seasonal Challenge', type: 'seasonal' },
                        'builderBase': { emoji: '', title: 'Builder Base Event', type: 'builder_base' },
                        'goldRush': { emoji: '', title: 'Resource Event', type: 'general' }
                    };
                    
                    const eventInfo = eventTypes[event.type] || { 
                        emoji: '', 
                        title: event.type.charAt(0).toUpperCase() + event.type.slice(1), 
                        type: 'general' 
                    };
                    
                    return {
                        title: eventInfo.title,
                        emoji: eventInfo.emoji,
                        description: `${eventInfo.title} is currently active! ${event.description || 'Check in-game for details.'}`,
                        start_date: event.startTime,
                        end_date: event.endTime,
                        event_type: eventInfo.type,
                        source: 'coc_api',
                        priority: 10,
                        is_active: new Date() >= new Date(event.startTime) && new Date() <= new Date(event.endTime)
                    };
                });
            }
        } catch (apiError) {
            logger.info('CoC Events API not available, using generated events only');
        }
        
        // Combine generated events with API events
        const allEvents = [...generatedEvents, ...cocEvents];
        
        // Add real-time status and countdown for events with dates
        const eventsWithStatus = allEvents.map(event => {
            const now = new Date();
            const startDate = event.start_date ? new Date(event.start_date) : null;
            const endDate = event.end_date ? new Date(event.end_date) : null;
            
            let status = 'active';
            let timeRemaining = null;
            
            if (startDate && endDate) {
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
        res.status(500).json({ error: 'Server error' });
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
