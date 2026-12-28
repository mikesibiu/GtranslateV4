/**
 * GTranslate V4 Server
 * Real-time speech translation using Google Cloud Speech-to-Text API
 * Stream proactively restarts at 290s (Google Cloud limit is ~305s)
 */

const crypto = require('crypto');
const cron = require('node-cron');
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const speech = require('@google-cloud/speech');
const { TranslationServiceClient } = require('@google-cloud/translate').v3;
const winston = require('winston');
const path = require('path');
const fs = require('fs');
const { useGrammaticalForms } = require('./glossary-grammar');
const { Audience, withoutGreeting } = require('./audience');
const { repairFrench } = require('./french-romanian');
const billingDb = require('./billing-db');
const { loadExtraWindows, isInCaptureWindow } = require('./capture-windows');
const TranslationRulesEngine = require('./translation-rules-engine');
const StreamPauseDetector = require('./stream-pause-detector');
const { GeminiSttStream, GEMINI_STT_MODEL } = require('./gemini-stt-stream');
const { EchoDetector } = require('./romanian-speech-filter');
const { normalizeSourceForMT, applyTermMappings, verifyReligiousTerms, preserveSourceNumbers, preserveDates, extractByWordLCP, extractByAlignmentFallback, cleanEnglishOutput } = require('./translation-post-processor');
const session = require('express-session');

// ===== CONFIGURATION =====
// Load environment variables if .env file exists
try {
    require('dotenv').config();
} catch (e) {
    // dotenv not installed, use defaults
}

// Load config.json for tunable parameters (env vars still override)
let APP_CONFIG = {};
try {
    APP_CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
} catch (e) {
    // config.json is optional — defaults below cover all values
}

const PORT = process.env.PORT || 3003;
const NODE_ENV = process.env.NODE_ENV || 'development';

// Visibility for the translation_log_archive safety-net cron job (see createSchema block
// below). This is now the sole durable capture path for off-schedule meetings, so a silent
// multi-hour failure here (as happened with an agent-side polling loop on 2026-09-26) needs
// to be checkable, not just logged and forgotten. Surfaced on GET /health.
const archiveStatus = { lastRunAt: null, lastError: null };
const MAX_CONNECTIONS = parseInt(process.env.MAX_CONNECTIONS || String(APP_CONFIG.connection?.maxConnections || 50));
const MAX_CONNECTIONS_PER_IP = parseInt(process.env.MAX_CONNECTIONS_PER_IP || String(APP_CONFIG.connection?.maxConnectionsPerIp || 5));
const INACTIVITY_TIMEOUT = parseInt(process.env.INACTIVITY_TIMEOUT || String(APP_CONFIG.connection?.inactivityTimeoutMs || 30 * 60 * 1000));
const MAX_AUDIO_CHUNK_SIZE = APP_CONFIG.audio?.maxChunkSize || 1024 * 1024; // 1MB per chunk
// A planned restart may happen this long before the limit, as soon as the speaker pauses.
const PLANNED_RESTART_WINDOW_MS = 25000;
const PLANNED_RESTART_TIMEOUT_MS = 5000; // Longest wait for the old stream's last results
const LAST_TRANSLATION_TIMEOUT_MS = 3000; // Then the longest wait for their translation
const STREAM_DURATION_LIMIT_MS = APP_CONFIG.stream?.durationLimitMs || 290000; // Proactive restart at 290s (Google limit is ~305s)
const TRANSLATION_TIMEOUT_MS = APP_CONFIG.translation?.timeoutMs || 15000; // Timeout for Google Translate API calls

const APP_PASSWORD = process.env.APP_PASSWORD || null;

// App version stamped onto translation_log rows (keep in sync with the badge in index.html).
// Was previously hardcoded 'v206', which mislabelled every logged row and undermined
// per-version log analysis.
const APP_VERSION = 'v259';

// Guard: SESSION_SECRET must be set in production — hardcoded fallback is a security hole
if (NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
    console.error('FATAL: SESSION_SECRET environment variable is not set. Refusing to start in production.');
    process.exit(1);
}
const sessionMiddleware = session({
    secret: process.env.SESSION_SECRET || 'gtranslate-dev-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: NODE_ENV === 'production',
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    }
});

// ===== LOGGING SETUP =====
const LOG_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
}
const LOG_FILE = path.join(LOG_DIR, 'gtranslate-v4.log');

// Initialize logger FIRST before using it
const logger = winston.createLogger({
    level: process.env.LOG_LEVEL || (NODE_ENV === 'production' ? 'info' : 'debug'),
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
            const metaStr = Object.keys(meta).length ? ` | ${JSON.stringify(meta)}` : '';
            return `[${timestamp}] [${level.toUpperCase()}] ${message}${metaStr}`;
        })
    ),
    transports: [
        new winston.transports.Console(),
        // Rotate to prevent unbounded disk growth on long-running Koyeb instances.
        // 10 MB per file, keep 5 files (~50 MB ceiling), oldest overwritten.
        new winston.transports.File({
            filename: LOG_FILE,
            maxsize: 10 * 1024 * 1024,
            maxFiles: 5,
            tailable: true
        })
    ]
});

// ===== GOOGLE CLOUD CREDENTIALS SETUP =====
// Support both file-based (local/Docker) and environment variable (Koyeb/Cloud) credentials
let googleCredentials;
let CREDENTIALS_PATH;
let credentialsProjectId = null;

if (process.env.GOOGLE_CREDENTIALS_JSON_B64) {
    // Koyeb deployment: base64-encoded JSON (avoids shell quoting issues with multiline JSON)
    try {
        const json = Buffer.from(process.env.GOOGLE_CREDENTIALS_JSON_B64, 'base64').toString('utf8');
        googleCredentials = JSON.parse(json);
        credentialsProjectId = googleCredentials.project_id || null;
        logger.info('✅ Using Google credentials from base64 environment variable');
    } catch (error) {
        logger.error('❌ Failed to parse GOOGLE_CREDENTIALS_JSON_B64 environment variable');
        logger.error('Error:', error.message);
        process.exit(1);
    }
} else if (process.env.GOOGLE_CREDENTIALS_JSON) {
    // Koyeb/Cloud deployment: credentials from environment variable
    try {
        googleCredentials = JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON);
        credentialsProjectId = googleCredentials.project_id || null;
        logger.info('✅ Using Google credentials from environment variable');
    } catch (error) {
        logger.error('❌ Failed to parse GOOGLE_CREDENTIALS_JSON environment variable');
        logger.error('Error:', error.message);
        process.exit(1);
    }
} else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    // Docker/VM deployment: credentials from file path
    const credPath = path.resolve(process.env.GOOGLE_APPLICATION_CREDENTIALS);
    const appDir = path.resolve(__dirname);

    // Resolve symlinks to get real path and prevent traversal attacks
    let realCredPath;
    try {
        realCredPath = fs.realpathSync(credPath);
    } catch (error) {
        logger.error('❌ Credentials file does not exist or is not accessible', {
            providedPath: process.env.GOOGLE_APPLICATION_CREDENTIALS,
            resolvedPath: credPath,
            error: error.message
        });
        process.exit(1);
    }

    // Only allow credentials files within the application directory or standard system paths
    const allowedDirs = [appDir, '/usr/', '/etc/'];
    const isAllowed = allowedDirs.some(dir => realCredPath.startsWith(path.resolve(dir)));
    if (isAllowed) {
        // Ensure it's actually a file, not a directory
        const stats = fs.statSync(realCredPath);
        if (!stats.isFile()) {
            logger.error('❌ Credentials path is not a file', { realCredPath });
            process.exit(1);
        }
        CREDENTIALS_PATH = realCredPath;
    } else {
        logger.error('❌ Credentials path outside allowed directories', { credPath, realCredPath });
        process.exit(1);
    }
    try {
        const rawCreds = fs.readFileSync(CREDENTIALS_PATH, 'utf8');
        const parsedCreds = JSON.parse(rawCreds);
        credentialsProjectId = parsedCreds.project_id || null;
    } catch (error) {
        logger.warn('⚠️ Unable to read project_id from credentials file', { error: error.message });
    }
} else {
    // Local development: credentials from default file
    CREDENTIALS_PATH = path.join(__dirname, 'google-credentials.json');
    if (fs.existsSync(CREDENTIALS_PATH)) {
        try {
            const rawCreds = fs.readFileSync(CREDENTIALS_PATH, 'utf8');
            const parsedCreds = JSON.parse(rawCreds);
            credentialsProjectId = parsedCreds.project_id || null;
        } catch (error) {
            logger.warn('⚠️ Unable to read project_id from default credentials', { error: error.message });
        }
    }
}

// ===== SPEECH ENGINE =====
// STT_ENGINE=gemini uses Gemini Transcribe Live, with Google Speech V1 as the automatic fallback.
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_STT_ENABLED = process.env.STT_ENGINE === 'gemini' && !!GEMINI_API_KEY;
const MAX_GEMINI_FAILURES = 2;
const GEMINI_HEALTHY_MS = 60000; // a session this old clears earlier failures
const GEMINI_RETRY_MS = 4 * 60 * 1000; // after a fallback, try Gemini again at the next restart after this

// ===== CHECK CREDENTIALS =====
if (googleCredentials) {
    // Using credentials from environment variable (Koyeb/Cloud)
    // Google Cloud clients will be initialized with explicit credentials
} else if (CREDENTIALS_PATH && fs.existsSync(CREDENTIALS_PATH)) {
    // Using credentials from file (local/Docker)
    process.env.GOOGLE_APPLICATION_CREDENTIALS = CREDENTIALS_PATH;
} else {
    logger.error('❌ Credentials not found!');
    logger.error('Please provide credentials via:');
    logger.error('  1. GOOGLE_CREDENTIALS_JSON environment variable (Koyeb/Cloud)');
    logger.error('  2. GOOGLE_APPLICATION_CREDENTIALS path (Docker/VM)');
    logger.error('  3. google-credentials.json file (Local development)');
    process.exit(1);
}

// ===== INITIALIZE GOOGLE CLOUD CLIENTS =====
const speechClient = googleCredentials
    ? new speech.SpeechClient({ credentials: googleCredentials })
    : new speech.SpeechClient();

const translateClient = googleCredentials
    ? new TranslationServiceClient({ credentials: googleCredentials })
    : new TranslationServiceClient();

// Get project ID and location for v3 API
const projectId = googleCredentials?.project_id || credentialsProjectId || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_PROJECT;
const location = process.env.GOOGLE_CLOUD_LOCATION || 'us-central1';
const parent = projectId ? `projects/${projectId}/locations/${location}` : null;
// Romanian → English only. The en→ro glossary (en-ro-religious-terms, the same list with its columns swapped)
// is still in Google Cloud but not used since v254, approved by the owner: against the published Romanian it
// made 778 of 1,064 passages worse and 126 better. verifyReligiousTerms corrects the terms Google misses.
const roEnGlossaryPath = parent ? `${parent}/glossaries/ro-en-religious-terms` : null;
// Helper: pick the right glossary path for a given translation direction
function getGlossaryPath(sourceLangCode, targetLangCode) {
    if (sourceLangCode === 'ro' && targetLangCode === 'en') return roEnGlossaryPath;
    return null; // no glossary for other language pairs
}
const translationModel = process.env.TRANSLATION_MODEL || 'advanced';

if (!projectId) {
    logger.error('❌ No Google Cloud project ID found - translations will fail');
    logger.error('Set project ID via:');
    logger.error('  1. GOOGLE_CLOUD_PROJECT environment variable');
    logger.error('  2. GCP_PROJECT environment variable');
    logger.error('  3. project_id in credentials JSON');
    process.exit(1);
}

logger.info('✅ Google Cloud Speech-to-Text client initialized');
logger.info('✅ Google Cloud Translation v3 client initialized', {
    projectId,
    location,
    translationModel,
    roEnGlossary: roEnGlossaryPath || 'disabled',
});

// Log startup configuration
logger.info('Server Configuration', {
    nodeEnv: NODE_ENV,
    port: PORT,
    maxConnections: MAX_CONNECTIONS,
    maxConnectionsPerIP: MAX_CONNECTIONS_PER_IP,
    inactivityTimeoutMs: INACTIVITY_TIMEOUT
});

// ===== EXPRESS SETUP =====
const app = express();
const server = http.createServer(app);

app.set('trust proxy', 1);
app.use(sessionMiddleware);

// Security headers middleware
app.use((req, res, next) => {
    // Content Security Policy
    res.setHeader('Content-Security-Policy',
        "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline'; " +
        "style-src 'self' 'unsafe-inline'; " +
        "connect-src 'self' ws: wss:; " +
        "img-src 'self' data:; " +
        "font-src 'self'; " +
        "object-src 'none'; " +
        "base-uri 'self'; " +
        "form-action 'self'; " +
        "frame-ancestors 'none'; " +
        "upgrade-insecure-requests"
    );

    // Other security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'microphone=*, camera=(), geolocation=(), payment=()');

    next();
});

// Build CORS allowlist once at startup (not per-request)
const _allowedOriginsSet = new Set([
    'http://localhost:3003',
    'http://127.0.0.1:3003',
    'https://gtranslate.farace.net',
    'https://translate.farace.net',
    'https://gtranslate-mysysadmin-aa6fe3a2.koyeb.app'
]);
// Allow additional origins from ALLOWED_ORIGINS env var (comma-separated)
if (process.env.ALLOWED_ORIGINS) {
    process.env.ALLOWED_ORIGINS.split(',').forEach(o => {
        const trimmed = o.trim();
        if (trimmed) _allowedOriginsSet.add(trimmed);
    });
}

// Strengthen CORS configuration
const io = socketIo(server, {
    cors: {
        origin: (origin, callback) => {
            // Allow same-origin requests (no origin header)
            if (!origin) return callback(null, true);

            if (_allowedOriginsSet.has(origin)) {
                callback(null, true);
            } else {
                logger.warn('CORS blocked origin', { origin });
                callback(new Error('Not allowed by CORS'));
            }
        },
        methods: ["GET", "POST"],
        credentials: true,
        allowedHeaders: ["Content-Type"]
    },
    // Additional Socket.IO security
    maxHttpBufferSize: 1e6, // 1MB max
    pingTimeout: 60000,
    pingInterval: 25000
});

io.engine.use(sessionMiddleware);

function requireAuth(req, res, next) {
    if (!APP_PASSWORD) return next();
    if (req.session && req.session.authenticated) return next();
    if (req.path && req.path.startsWith('/api/')) return res.status(401).json({ error: 'Authentication required' });
    res.redirect('/login');
}

app.get('/login', (req, res) => {
    if (!APP_PASSWORD || (req.session && req.session.authenticated)) return res.redirect('/');
    res.sendFile(path.join(__dirname, 'login.html'));
});

// Per-IP login rate limiter: max 10 attempts/min. APP_PASSWORD is the only gate
// on a paid API surface, so throttle brute-force attempts. Map is opportunistically
// pruned to bound memory under distributed attempts.
const _loginAttempts = new Map(); // ip -> [timestamps within the 60s window]
function _loginRateOk(ip) {
    const now = Date.now();
    const cutoff = now - 60000;
    if (_loginAttempts.size > 5000) {
        for (const [k, times] of _loginAttempts) {
            const kept = times.filter(t => t >= cutoff);
            if (kept.length) _loginAttempts.set(k, kept); else _loginAttempts.delete(k);
        }
        // Hard cap: under a distributed burst every entry may be fresh (stale-prune
        // removes nothing), so evict oldest-inserted keys to keep memory bounded.
        while (_loginAttempts.size > 10000) {
            _loginAttempts.delete(_loginAttempts.keys().next().value);
        }
    }
    const arr = (_loginAttempts.get(ip) || []).filter(t => t >= cutoff);
    if (arr.length >= 10) { _loginAttempts.set(ip, arr); return false; }
    arr.push(now);
    _loginAttempts.set(ip, arr);
    return true;
}

// Constant-time password comparison. Hashing both sides to a fixed 32 bytes keeps
// timingSafeEqual's inputs equal-length and avoids leaking the password length.
function _passwordMatches(provided, expected) {
    if (!expected) return false;
    const a = crypto.createHash('sha256').update(String(provided)).digest();
    const b = crypto.createHash('sha256').update(String(expected)).digest();
    return crypto.timingSafeEqual(a, b);
}

app.post('/login', express.urlencoded({ extended: false }), (req, res) => {
    if (!_loginRateOk(req.ip)) {
        return res.redirect('/login?error=1');
    }
    const password = (req.body && req.body.password) || '';
    if (APP_PASSWORD && _passwordMatches(password, APP_PASSWORD)) {
        req.session.authenticated = true;
        return res.redirect('/');
    }
    res.redirect('/login?error=1');
});

app.get('/logout', (req, res) => {
    req.session.destroy(() => res.redirect('/login'));
});

// Translate Hub — serve hub page when accessed via translate.farace.net (no auth required)
app.get('/', (req, res, next) => {
    const host = (req.hostname || '').toLowerCase();
    if (host.startsWith('translate.')) {
        res.set('Cache-Control', 'no-cache');
        return res.sendFile(path.join(__dirname, 'translate-hub.html'));
    }
    next();
});

app.get('/', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/app', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/billing', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'billing.html'));
});

app.get('/audio-processor.js', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'audio-processor.js'));
});

app.get('/client-utils.js', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'client-utils.js'));
});

app.get('/client.js', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'client.js'));
});

app.get('/client-audio.js', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'client-audio.js'));
});

app.get('/client-session.js', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'client-session.js'));
});

app.get('/client-tts.js', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'client-tts.js'));
});

app.get('/client-init.js', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'client-init.js'));
});

app.get('/favicon.ico', (req, res) => res.status(204).end());

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
        archive: archiveStatus
    });
});

// ===== BILLING API ENDPOINTS =====

// Track usage (called from client)
app.post('/api/billing/track', requireAuth, express.json(), async (req, res) => {
    try {
        const { type, amount, language } = req.body;

        // Validate input
        if (!type || !amount || !language) {
            return res.status(400).json({ error: 'Missing required fields: type, amount, language' });
        }

        if (!['stt', 'translation', 'glossary'].includes(type)) {
            return res.status(400).json({ error: 'Invalid type. Must be: stt, translation, or glossary' });
        }

        if (typeof amount !== 'number' || amount < 0) {
            return res.status(400).json({ error: 'Amount must be a positive number' });
        }

        // Cap per-request amount to prevent data inflation from malformed/malicious clients
        const MAX_BILLING_AMOUNT = 50000;
        if (amount > MAX_BILLING_AMOUNT) {
            return res.status(400).json({ error: `Amount exceeds maximum allowed value (${MAX_BILLING_AMOUNT})` });
        }

        // Track usage in database
        const success = await billingDb.trackUsage(type, amount, language);

        if (success) {
            res.json({ success: true });
        } else {
            res.status(500).json({ error: 'Failed to track usage' });
        }
    } catch (error) {
        logger.error('Error tracking billing usage:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get usage summary
app.get('/api/billing/summary', requireAuth, async (req, res) => {
    try {
        const { startDate, endDate } = req.query;

        // Default to current month if no dates provided
        const start = startDate ? new Date(startDate) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
        const end = endDate ? new Date(endDate) : new Date();

        const summary = await billingDb.getUsageSummary(start, end);

        res.json({
            success: true,
            startDate: start.toISOString().split('T')[0],
            endDate: end.toISOString().split('T')[0],
            data: summary
        });
    } catch (error) {
        logger.error('Error getting billing summary:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get daily usage for charts
app.get('/api/billing/daily', requireAuth, async (req, res) => {
    try {
        const days = parseInt(req.query.days || '30');

        if (days < 1 || days > 365) {
            return res.status(400).json({ error: 'Days must be between 1 and 365' });
        }

        const dailyUsage = await billingDb.getDailyUsage(days);

        res.json({
            success: true,
            days,
            data: dailyUsage
        });
    } catch (error) {
        logger.error('Error getting daily usage:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// ===== INTERNAL CAPTURE ENDPOINT =====
// Manual/ad-hoc trigger to snapshot translation_log → meeting_snapshots on demand.
// The regular Thu/Sun captures are scheduled in-process via node-cron (see
// meetingSchedules below), not by this endpoint or an external cron service.
// Auth: Bearer token via CAPTURE_TOKEN env var (set on Koyeb) — returns 503 if unset.

// Simple in-memory rate limiter: max 10 calls per minute
const _captureCalls = [];
function _captureRateOk() {
    const now = Date.now();
    const cutoff = now - 60000;
    while (_captureCalls.length && _captureCalls[0] < cutoff) _captureCalls.shift();
    if (_captureCalls.length >= 10) return false;
    _captureCalls.push(now);
    return true;
}

app.post('/internal/capture-logs', express.json({ limit: '4kb' }), async (req, res) => {
    if (!_captureRateOk()) {
        return res.status(429).json({ error: 'Too many requests' });
    }

    const captureToken = process.env.CAPTURE_TOKEN;
    if (!captureToken) {
        return res.status(503).json({ error: 'Capture endpoint not configured' });
    }

    const authHeader = req.headers['authorization'] || '';
    const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    // Constant-time comparison to prevent timing attacks
    const tokensMatch = provided.length === captureToken.length &&
        crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(captureToken));
    if (!tokensMatch) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    // Restrict label to safe characters only
    const rawLabel = (req.body && req.body.label) ? String(req.body.label) : 'manual';
    const label = /^[\w-]{1,64}$/.test(rawLabel) ? rawLabel : 'manual';

    try {
        const count = await billingDb.captureSnapshot(label);
        logger.info(`📸 Meeting snapshot captured: ${count} rows, label="${label}"`);
        res.json({ success: true, rows: count, label });
    } catch (error) {
        logger.error('Capture snapshot error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// ===== INTERNAL MEETING-ROWS ENDPOINT (read-only) =====
// Used by the automatic after-meeting review (a scheduled Claude Code routine): it first checks
// whether a meeting happened that day (rows: [] → nothing to review), then analyses the rows.
// Auth: Bearer REVIEW_TOKEN — a separate, read-only token so the review can never trigger
// captures or touch anything else. 503 if unset or shorter than 32 chars. Only FAILED attempts
// are throttled (own bucket, checked after auth), so strangers probing the URL cannot lock the
// review out.
const _reviewFailures = [];
function _reviewFailureRateOk() {
    const cutoff = Date.now() - 60000;
    while (_reviewFailures.length && _reviewFailures[0] < cutoff) _reviewFailures.shift();
    return _reviewFailures.length < 20;
}

/** Checks the Bearer REVIEW_TOKEN; on failure sends the error response and returns false. */
function _requireReviewToken(req, res) {
    res.set('Cache-Control', 'no-store');
    const reviewToken = process.env.REVIEW_TOKEN;
    if (!reviewToken || reviewToken.length < 32) {
        res.status(503).json({ error: 'Review endpoint not configured' });
        return false;
    }
    const authHeader = req.headers['authorization'] || '';
    const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    // Compare fixed-length digests: timingSafeEqual throws on unequal byte lengths, which a
    // multibyte header of equal string length would otherwise cause.
    const digest = (x) => crypto.createHash('sha256').update(String(x)).digest();
    const tokensMatch = provided.length > 0 && crypto.timingSafeEqual(digest(provided), digest(reviewToken));
    if (!tokensMatch) {
        // Throttle only bad attempts; a valid token is always served.
        if (!_reviewFailureRateOk()) {
            res.status(429).json({ error: 'Too many requests' });
            return false;
        }
        _reviewFailures.push(Date.now());
        res.status(401).json({ error: 'Unauthorized' });
        return false;
    }
    return true;
}

app.get('/internal/meeting-rows', async (req, res) => {
    if (!_requireReviewToken(req, res)) return;
    const date = String(req.query.date || '');
    // Round-trip check rejects impossible dates (2026-02-30) before they reach Postgres.
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
    if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
        return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }
    try {
        const [rows, events] = await Promise.all([billingDb.getMeetingRows(date), billingDb.getMeetingEvents(date)]);
        res.json({ date, timezone: 'Europe/Bucharest', count: rows.length, rows, events });
    } catch (error) {
        logger.error('Meeting rows query error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// ===== INTERNAL TRANSLATE-CHECK ENDPOINT (review only) =====
// Lets the automatic review test whether a glossary entry is hurting a sentence: each Romanian
// sentence comes back translated WITH the live ro→en glossary and WITHOUT it, in one API call.
// Same REVIEW_TOKEN. Bounded cost: ≤20 sentences of ≤600 chars per call, ≤30 calls per hour.
const _translateCheckCalls = [];
app.post('/internal/translate-check', (req, res, next) => {
    // Authenticate before parsing the body, so strangers cannot make the server parse 32 KB.
    if (_requireReviewToken(req, res)) next();
}, express.json({ limit: '32kb' }), async (req, res) => {
    const cutoff = Date.now() - 3600000;
    while (_translateCheckCalls.length && _translateCheckCalls[0] < cutoff) _translateCheckCalls.shift();
    if (_translateCheckCalls.length >= 30) {
        return res.status(429).json({ error: 'Hourly limit reached (30 calls)' });
    }
    const sentences = req.body && req.body.sentences;
    if (!Array.isArray(sentences) || sentences.length < 1 || sentences.length > 20 ||
        !sentences.every(x => typeof x === 'string' && x.trim().length > 0 && x.length <= 600)) {
        return res.status(400).json({ error: 'sentences must be 1-20 non-empty strings of at most 600 chars' });
    }
    const glossary = getGlossaryPath('ro', 'en');
    if (!parent || !glossary) {
        return res.status(503).json({ error: 'Translation or glossary not configured' });
    }
    _translateCheckCalls.push(Date.now());
    try {
        const request = {
            parent, contents: sentences, mimeType: 'text/plain',
            sourceLanguageCode: 'ro', targetLanguageCode: 'en',
            glossaryConfig: { glossary, ignoreCase: true },
        };
        if (translationModel === 'nmt') request.model = `${parent}/models/nmt`;
        const [response] = await translateClient.translateText(request);
        res.json({
            results: sentences.map((source, i) => {
                const withGlossary = response.glossaryTranslations?.[i]?.translatedText ?? null;
                const withoutGlossary = response.translations?.[i]?.translatedText ?? null;
                return { source, withGlossary, withoutGlossary, shown: useGrammaticalForms(withGlossary, withoutGlossary) };
            }),
        });
    } catch (error) {
        logger.error('Translate-check error:', { error: error.message });
        res.status(502).json({ error: 'Translation API error' });
    }
});

// ===== HELPER FUNCTIONS =====

/**
 * Translation with exponential backoff retry logic
 * Uses Translation API v3 with glossary support for improved accuracy
 * Handles transient failures (503, 429, network errors) and glossary fallback
 */
async function translateWithRetry(text, targetLang, sourceLanguage, clientId, greeting = null, maxRetries = 3) {
    if (!parent) {
        logger.error('Translation failed - no project ID configured', { clientId });
        throw new Error('Translation service not properly configured');
    }

    // Validate source language
    if (!sourceLanguage || typeof sourceLanguage !== 'string') {
        logger.error('Invalid source language parameter', { clientId, sourceLanguage });
        throw new Error('Source language is required for translation');
    }

    // Pick direction-appropriate glossary (ro→en only; null for other pairs)
    const sourceLangCode = sourceLanguage.includes('-')
        ? sourceLanguage.split('-')[0]
        : sourceLanguage;
    let activeGlossaryPath = getGlossaryPath(sourceLangCode, targetLang);

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            // Build translation request
            const request = {
                parent: parent,
                contents: [greeting ? greeting.text + text : text],
                mimeType: 'text/plain',
                sourceLanguageCode: sourceLangCode,
                targetLanguageCode: targetLang,
            };

            // Add model parameter only if using 'nmt' (standard neural translation)
            // Don't specify model to use Google's latest/best automatic model selection
            if (translationModel === 'nmt') {
                request.model = `${parent}/models/nmt`;
            }
            // For 'advanced', omit model parameter to use Google's best available model

            // Add direction-appropriate glossary if available
            if (activeGlossaryPath) {
                request.glossaryConfig = {
                    glossary: activeGlossaryPath,
                    ignoreCase: true  // Case-insensitive for JW domain terms
                };
                logger.debug('Using glossary for translation', { glossaryPath: activeGlossaryPath, clientId });
            }

            const [response] = await translateClient.translateText(request);

            // When a glossary was applied, prefer glossary_translations (glossary-aware result)
            const withGlossary = activeGlossaryPath && response.glossaryTranslations?.[0]?.translatedText;
            const translation = withGlossary // useGrammaticalForms knows English endings only
                ? (targetLang.split('-')[0] === 'en' ? useGrammaticalForms(withGlossary, response.translations?.[0]?.translatedText) : withGlossary)
                : response.translations[0].translatedText;

            if (!greeting) return translation;
            const withoutIt = withoutGreeting(translation, greeting, text);
            if (withoutIt !== null) return withoutIt;
            logger.warn('Greeting not found in the translation, translating without it', { clientId });
            greeting = null; // never show it
            attempt--;
        } catch (error) {
            const errorCode = error.code ? String(error.code) : '';
            const errorMessage = error.message || '';

            // Check if this is a glossary-related error
            const isGlossaryError = errorMessage.includes('glossary') ||
                                   errorMessage.includes('NOT_FOUND') ||
                                   errorCode === '5'; // NOT_FOUND code

            // If glossary error on first attempt with glossary, retry without glossary
            if (isGlossaryError && activeGlossaryPath) {
                logger.warn('Glossary not found or error, retrying without glossary', {
                    clientId,
                    glossaryPath: activeGlossaryPath,
                    error: errorMessage
                });
                activeGlossaryPath = null;
                // Don't count this as a retry attempt - try again immediately
                attempt--;
                continue;
            }

            // Check if error is retryable (transient network/service issues)
            const isRetryable = errorCode === '503' ||
                               errorCode === '429' ||
                               errorCode === '14' ||  // UNAVAILABLE
                               errorCode === '8' ||   // RESOURCE_EXHAUSTED
                               error.code === 503 ||
                               error.code === 429 ||
                               error.code === 14 ||
                               error.code === 8 ||
                               error.code === 'ECONNRESET' ||
                               error.code === 'ETIMEDOUT' ||
                               error.code === 'UNAVAILABLE' ||
                               error.code === 'RESOURCE_EXHAUSTED';

            if (!isRetryable || attempt === maxRetries) {
                logger.error('Translation failed (non-retryable or max retries)', {
                    clientId,
                    attempt,
                    error: errorMessage,
                    code: error.code,
                    sourceLanguage,
                    targetLang,
                    usedGlossary: !!activeGlossaryPath
                });
                throw error;
            }

            const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
            logger.warn(`Translation retry ${attempt}/${maxRetries}`, {
                clientId,
                error: errorMessage,
                code: error.code,
                delayMs: delay
            });
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
}

// ===== SOCKET.IO CONNECTION HANDLING =====
let activeConnections = 0;
const connectionsByIp = new Map(); // Track connections per IP

// Fallback single-word translations for common Romanian terms that may pass through
// unchanged. Static data — module-scoped so it isn't reallocated per connection.
const FALLBACK_TRANSLATIONS = {
    gheata: 'ice',
    gheată: 'boot',
    gheață: 'ice'
};

io.on('connection', (socket) => {
    // Reject unauthenticated socket connections
    if (APP_PASSWORD && !(socket.request.session && socket.request.session.authenticated)) {
        socket.emit('connection-error', { message: 'Authentication required', code: 'UNAUTHORIZED' });
        socket.disconnect(true);
        return;
    }

    // Get client IP address (trust proxy: read x-forwarded-for behind Koyeb)
    const xForwardedFor = socket.handshake.headers['x-forwarded-for'];
    const clientIp = xForwardedFor
        ? xForwardedFor.split(',')[0].trim()
        : (socket.handshake.address || socket.conn.remoteAddress);

    // Check global connection limit
    if (activeConnections >= MAX_CONNECTIONS) {
        logger.warn('Connection rejected - max connections reached', {
            activeConnections,
            maxConnections: MAX_CONNECTIONS,
            clientIp
        });
        socket.emit('connection-error', {
            message: 'Server is at maximum capacity. Please try again later.'
        });
        socket.disconnect(true);
        return;
    }

    // Check per-IP connection limit
    const ipConnections = connectionsByIp.get(clientIp) || 0;
    if (ipConnections >= MAX_CONNECTIONS_PER_IP) {
        logger.warn('Connection rejected - max connections per IP reached', {
            clientIp,
            connections: ipConnections,
            maxPerIp: MAX_CONNECTIONS_PER_IP
        });
        socket.emit('connection-error', {
            message: 'Too many connections from your IP address. Please try again later.'
        });
        socket.disconnect(true);
        return;
    }

    activeConnections++;
    connectionsByIp.set(clientIp, ipConnections + 1);

    const clientId = socket.id.substring(0, 8);

    logger.info('✅ Client connected', {
        socketId: socket.id,
        clientIp,
        totalConnections: activeConnections,
        ipConnections: ipConnections + 1
    });
    billingDb.logEvent({ clientId: socket.id.substring(0, 8), kind: 'client_connected' });

    let recognizeStream = null;
    let currentLanguage = 'ro-RO';
    let targetLanguage = 'en';
    let accumulatedText = '';
    let translationCount = 0;
    let sessionActive = false;
    let restartStreamTimer = null;
    let lastInterimText = '';
    let lastTranslationTime = null; // Track when last translation happened for 15s max interval
    let translationInterval = 6000; // Store translation interval for restarts
    let lastActivityTime = Date.now();
    let inactivityTimer = null;
    const INACTIVITY_TIMEOUT_MS = INACTIVITY_TIMEOUT; // Use config value
    let isRestarting = false; // Prevent race conditions during auto-restart
    let translationInFlight = false; // Prevent concurrent translations (race condition fix)
    let pendingTranslationQueue = []; // Queue of deferred final translations (replaces single slot — fast speakers fired multiple isFinals while one was in-flight, middle sentences were silently dropped)
    const MAX_PENDING_QUEUE_DEPTH = 4; // Drop oldest when queue exceeds this depth (prevents flood on network spike)
    let restartTimeout = null; // Track the scheduled restart timeout
    let restartAttempts = 0; // Track restart attempts
    const MAX_RESTART_ATTEMPTS = 10; // Maximum auto-restart attempts
    let audioBufferDuringRestart = []; // Buffer audio during stream restarts
    let replayedChunks = 0; // of those, audio put back to be heard again; does not count towards the limit
    let audioBufferWarned = false; // Flag to log buffer-full warning only once
    let streamDurationTimer = null; // Proactive restart timer (290s)
    // Max chunks to buffer (~85 ms each, ~10 s). Must outlast both planned-restart timeouts.
    const MAX_AUDIO_BUFFER_SIZE = APP_CONFIG.stream?.maxAudioBufferSize || 120;
    let isDraining = false; // Planned restart: old stream is delivering its last results, new audio is buffered
    let drainTimer = null; // Gives up waiting for the old stream's last results
    let drainPollTimer = null; // Waits for the last translation of the old stream
    let streamStartedAt = 0; // When the current recognition stream was opened
    let pauseDetector = new StreamPauseDetector(); // Finds a pause to switch streams in
    let translationRules = null; // Centralized translation rules engine
    let audience = new Audience();
    let currentMode = 'talks'; // Persist selected mode across restarts
    let geminiFallbackAt = 0;
    let lastEchoRestart = 0;
    let voiceOn = false; // The phone speaks the English (EarBuds mode, not paused)
    let voiceOffAt = 0;
    const voiceAudible = () => voiceOn || Date.now() - voiceOffAt < 5000; // its last words may still be on the way
    const echoDetector = new EchoDetector(); // Notices the app's own voice coming back through the microphone
    let geminiFailures = 0; // Consecutive Gemini failures; at the limit this connection uses Google Speech
    let consecutiveAudioTimeouts = 0; // Guard against infinite restart storm during silence
    let lastTextChangeTime = Date.now(); // Track when text last changed for pause detection
    // v160: full-text-then-extract restored with the KEY FIX: committedTranslation = translatedFull
    // (not committedTranslation = prev_committed + emitted, which caused cascade divergence in v155)
    let committedUtteranceId = null; // Utterance (rules engine id) that committedTranslation belongs to
    let committedTranslation = ''; // Full translation emitted so far (reset on session start)
    let lastFullTranslation = ''; // Last full-transcript translation (for LCP matching)
    // Monotonic stream generation. Bumped whenever the LCP state is reset (new/restarted
    // stream) or the stream is torn down. A performTranslation call captures the generation
    // at dispatch; if it changes before the (awaited) Google Translate call returns, the
    // result belongs to a stream that no longer exists and must be discarded rather than
    // clobbering the new stream's committedTranslation or emitting a stale line.
    let streamGeneration = 0;

    // Domain-specific STT phrase hints to reduce mis-hearings (e.g., “vestitori”)
    // STT phrase hints — boost domain-specific vocabulary the base model struggles with.
    //
    // RULES FOR THIS LIST:
    //  1. Only include words/phrases that actually fail without hints.
    //  2. Prefer multi-word phrases over single tokens — single-token hints cause the
    //     decoder to commit early, then decode the NEXT word with weakened beam energy,
    //     producing garbles in the immediately following word (confirmed root cause).
    //  3. NEVER include high-frequency Romanian function words or particles.
    //     “mai” (meaning “more/also/still”) appears in virtually every sentence;
    //     boosting it at any level creates a global attractor that garbles adjacent tokens.
    //  4. Boost is set to 10 (half of Google's documented max of 20). Max boost=20
    //     explicitly increases false positives per Google documentation.
    const STT_PHRASE_HINTS = [
        'vestitori',
        // 2026-11-15 meeting: each was misheard and then faithfully mistranslated
        // ("spirit of the moon", "how detoxifying", "pills", "Quran", "privilege" left untranslated).
        'spiritul lumii',
        'spirit al lumii',
        'prietenia cu lumea',
        'prieten al lui Iehova',
        'prieteni ai lui Iehova',
        'adulter spiritual',
        'turn de veghe',
        'Turnul de Veghe',
        'cât este de toxic',
        'un privilegiu',
        'Bastilia',
        'sclavul fidel și prevăzător',
        'regele Nordului',
        'regele Sudului',
        'Martorii lui Iehova',
        // Convention vocabulary — use only multi-word forms to avoid early-commit garbling
        // (single-token 'congres'/'congrese' removed: they caused adjacent-word substitutions)
        'congres special',
        'congrese speciale',
        'congres regional',
        'congrese regionale',
        'congres de circuit',
        'congrese de circuit',
        'asistența totală',
        'glosar',
        'traducere',
        'EarBuds',
        'gheață',
        'gheată',
        'Noua Zeelandă',
        'New Zealand',
        'New York',
        'New World',
        'nume nou',
        'nume noi',
        // Joy/rejoice vocabulary — prevents “bucuriei” → English “rejoice” code-switch
        'bucurie',
        'bucuriei',
        'bucurați-vă',
        'bucurați',
        'cartea bucuriei',
        // Congregation — prevents STT code-switch and helps Translation API pick “congregation” not “church”
        'congregație',
        'congregației',
        'congregațiile',
        'congregații',
        // Location/context terms
        'domiciliu',   // prevents mishearing as “domesti” (house arrest / home territory)
        'Domești',     // Romanian village name (JW preaching territory reports)
        'Tongo',       // stadium/venue name (STT garbles to “Togo” — country in Africa)
        // Hospitality/kindness vocabulary — prevents “bunătate” (kindness) → “bani” (money)
        'bunătate',
        'bunătatea',
        'cu bunătate',
        // Biblical people — commonly garbled by STT in JW meeting context
        // NOTE: Single-token proper nouns are an accepted exception to the multi-word preference.
        // Biblical names have no adjacent-word ambiguity the decoder can exploit, so early-commit
        // risk is low. All other hints below remain multi-word.
        'Isaia',       // Isaiah → STT produces "Nisa aia", "zona" etc. for Bible book references
        'Ieremia',     // Jeremiah
        'Ezechiel',    // Ezekiel
        'Avraam',      // Abraham
        'David',       // King David → STT produced "Daddy" (Yankee) in one session
        'Iacov',       // Jacob → STT produced "Yankee" in one session
        'Moise',       // Moses
        'Varnava',     // Barnabas → STT produced "banaval" (2026-04-05 session)
        'Barnaba',     // alternate Romanian form of Barnabas
        'Galileea',    // Galilee — proper noun, acceptable single-token exception
        // New Testament locations — multi-word forms for Sea of Galilee
        'marea Galileii',    // Sea of Galilee
        'marea Galileei',    // alternate genitive form
        // Bible books often referenced by short name — use multi-word to avoid false-positives
        // ('fapte' = "deeds/actions" in ordinary speech — single token would over-commit)
        'Fapte apostolilor', // Acts of the Apostles
        'cartea Fapte',      // "the book of Acts" reference form
        // Motivation vocabulary — prevents STT substitution pură→fură (2026-04-05 session)
        'motivație pură',    // pure motivation
        'motivație greșită', // wrong motivation
        // Demon possession — referenced in Acts/Gospels discussions
        'posedat de demon',
        'posedate de demon',
        'posedat de demoni',
        // Prostration/bowing — s-au plătit (paid) confused with s-au plecat (bowed)
        's-au plecat',       // they bowed
        's-au prosternat',   // they prostrated themselves
        // Field service/ministry vocabulary
        'serviciul de predicare',  // preaching service/ministry
        'serviciul de teren',      // field service
        // Pioneering — multi-word forms per rule 2 above (avoid single-token common nouns);
        // "pionierat"/"pionieră" bare forms already hinted below (line ~1128)
        'pionier auxiliar',
        'pionier permanent',
        'pionier special',
        'sunt pionier',
        'a face pionierat',
        // Persecution — multi-word forms; STT mishears "suferă persecuții" as "se vinde persecuții"
        // (2026-09-26 session: "sell persecution" instead of "suffer persecution")
        'suferă persecuții',
        'persecuție religioasă',
        'sub persecuție',
        'au fost persecutați',
        // Biblical Hebrew words in common Romanian JW use
        'cei răi',     // the wicked ones → STT produced "cei răni" (wounded) — Matthew 5:45
        'cei drepți',  // the righteous ones
        'cei buni',    // the good ones
        // Months — Romanian only; 'mai' OMITTED (it's the most common Romanian particle;
        // boosting it globally destroys token-boundary stability throughout every sentence)
        'ianuarie','februarie','martie','aprilie','iunie','iulie','august','septembrie','octombrie','noiembrie','decembrie',
        'january','february','march','april','may','june','july','august','september','october','november','december',
        // Watchtower magazine — prevents STT from garbling "Turnul de Veghe" to phonetic variants
        'Turnul de Veghe',
        'revista Turnul de Veghe',
        // Romanian name "Edi" — prevents Google STT from mishearing as other words
        'Edi',
        // Convention — definite article forms ("congresul/adunarea") not covered by bare "congres" hints
        // STT mishears "congresul de circuit" as "congresul de tip construcție" without boosting
        'congresul de circuit',
        'congresul regional',
        'congresul special',
        'adunare de circuit',
        'adunarea de circuit',
        'adunarea locală',
        // "sclavul fidel și prevăzător" (the faithful and discreet slave) — core JW term; STT
        // garbled it to the non-word "sclavofiber" (2026-08-16 meeting). Phrase forms only.
        'sclavul fidel',
        'sclavul fidel și prevăzător',
        'sclavul fidel și înțelept',
        // Core religious figures — bare forms needed; "gumă"/"mama" misheard from these
        // Single-token proper nouns are acceptable (no adjacent-word ambiguity risk)
        'Iehova',
        'Isus',
        'Isus Hristos',
        'Dumnezeu',
        // Daniel 12:4 — "sigilează" (seal up) misheard as "frigideaza" (non-word)
        // Using phrase form only (safer than bare verb — avoids early-commit on the following word)
        'sigilează cartea',
        // New Testament disciples — "ucenicii" misheard as "felii" (slices)
        'ucenicii',
        'ucenicul',
        // Bible study vocabulary — "studiul" misheard as "soțul" (husband)
        'studiul',
        // Holy/sacred vocabulary — "sfântă" misheard as "scurtă" (short) during 1 Peter 2:9 reading
        // (2026-04-30: "o națiune sfântă" → "a short nation")
        'sfântă',
        'sfânt',
        'sfinte',
        'Duhul Sfânt',    // Holy Spirit — very frequent, never boosted until now
        // 1 Peter 2:9 vocabulary — the full verse is read regularly; multi-word forms are safer
        'preoție regală',   // royal priesthood
        'neam ales',        // chosen race/people
        'națiune sfântă',   // holy nation (directly prevents "short nation" mishear)
        // Apostle names — commonly garbled when reading the list of the 12 (2026-05-14 session)
        'Alfeu',            // Alphaeus — STT produces "alfel" (non-word)
        'Iuda Tadeu',       // Judas Thaddaeus — STT produces "Iulian Tadeu" (modern Romanian name)
        'Tadeu',            // Thaddaeus — standalone form
        // Brothers — "frați/frații" misheard as "franci/francii" (francs/the francs)
        // Very common word in JW meetings; the /ts/ cluster triggers the French-currency mishear
        'frați',
        'frații',
        // Gentiles/nations — "neamurilor" misheard as "național" in Matthew 10:5 context
        'neamurilor',       // of the nations/Gentiles
        // Vulnerable — "vulnerabilă" misheard as "pulberabilă" (non-word from "pulbere" = powder)
        // (2026-05-14: "o minoritate religioasă pulberabilă" → "a pulverizable religious minority")
        // Bare adjective form included alongside phrase form: unlike bare verb/noun hints,
        // "vulnerabilă" has a sufficiently distinct phoneme cluster that early-commit risk is low.
        // Remove the bare form if a future session shows adjacent-word garbling from the boost.
        'vulnerabilă',
        'minoritate vulnerabilă',
        // Branch Committee — "Ramură" misheard causing Google Translate to output "psychiatric"
        // (2026-05-17 live: "Comitetul de Ramură" → "Psychiatric committee")
        'Comitetul de Ramură',
        'Ramură',
        // Proper names — merged into single token by STT when speaker has Romanian accent
        'Jesse Morries',    // (2026-05-17: "Jesse Morries" → "Jessimoores")
        // Matthew 24:45 — "faithful and discreet slave"
        'sclavul fidel și prevăzător',
        // Branch office committee — STT garbles to "Psychiatric committee"
        'Comitetul Filialei',
        'Comitetul de Filială',
        // Isaiah — STT produces "SAE" (2026-05-17: "SAE iată mă trimite mă" for Isa 6:8)
        'Isaia',
        // Theocratic — STT splits to "de ocratică", Google Translate outputs "democratic"
        'teocratică',
        'istoria noastră teocratică',
        // Most High — "Iehova cel preaînalt" misheard as "Ilfov" (Romanian county name)
        'cel preaînalt',
        'Iehova cel preaînalt',
        // Convention delegates — STT produces "congressmen"
        'congresiști',
        // JW book title — "Bucurați-vă pentru totdeauna de viață!"
        'Bucurați-vă pentru totdeauna de viață',
        // "în curând" (soon) — STT truncates to "în cur" (vulgar); boosting full form prevents this.
        // Multi-word hint is safe: "în" alone would be toxic (high-frequency preposition) but
        // the two-token sequence only boosts "în" when immediately followed by "curând". Do NOT
        // split into bare 'curând'. Confirmed: 2026-05-21 — "în cur" → "in the ass".
        'în curând',
        // "încurajare" (encouragement) — STT splits to "în curajare" → Google Translate: "in courage".
        // Common noun (not proper), but 5-syllable distinctive phoneme cluster means early-commit
        // risk is low. Remove if adjacent-word garbling is observed in a future session.
        // Confirmed: 2026-05-21 — "primesc în curajare" → "I receive in courage"
        'încurajare',
        // Evacuation vocabulary — "calea de evacuare" (evacuation route) misheard as "câine de evacuare"
        // (evacuation dog) → Google Translate: "rescue dog"; fire safety talk (2026-05-21 session)
        'calea de evacuare',
        'căile de evacuare',
        // New Testament names — commonly garbled in Lazarus story discussions (John 11, 2026-05-21)
        'Lazăr',            // Lazarus → STT produced "laser" (English tech word)
        'Marta',            // Martha → STT produced "Balta" (swamp/pond)
        // Fire safety vocabulary — "starea morților" (condition of the dead) garbled to "starea morală"
        // in the same meeting where fire safety was discussed; multi-word form is safe
        'starea morților',
        // Kingdom Hall fire safety — "casa de cult" (house of worship) garbled to "cașul de Cult"
        'casa de cult',
        // "în pofida" (despite) — STT garbles to "profita"/"împofiza" (2026-05-24 WT audio test)
        'în pofida',
        // "meditând" (meditating) — STT garbles to "medicând" (consulting/medicating)
        'meditând',
        // Recreational activities — STT drops "re" prefix: "recreative" → "creative"
        'activități recreative',
        'recreative',
        // Relaxation — STT garbles "destindere" → "distingere" (discernment)
        'destindere',
        'destinderii',
        // Fully/completely — STT garbles "deplin" → "de pâine" (of bread!)
        'deplin',
        'în mod deplin',
        // Immoral — STT drops 'i': "imorale" → "morale"
        'scene imorale',
        'imorale',
        // Crisis vs socket — STT confuses "criză" (crisis) with "priză" (socket) (2026-05-24 Awake audio test)
        'criză',
        'în criză',
        // "evitați" (avoid) → STT hears "elitele" (the elites) (2026-05-24 Awake audio test)
        'evitați',
        // James 1:19 "fii prompt la ascultare" → STT produces "fibrom la ascultare" (fibroid!)
        'fii prompt',
        'prompt la ascultare',
        // "ostili" (hostile) → STT produces "osiri" (nonsense) (2026-05-24 Awake audio test)
        'ostili',
        // "pripiți" (hasty/rash) → STT produces "pitiți" (crouching) (2026-05-24 Awake audio test)
        'pripiți',
        // "șomajului" (unemployment) — STT truncates mid-word (2026-05-24 Awake audio test)
        'șomajului',
        'rata șomajului',
        // Section title "De ce are importanță" — STT: "are" → "ai" (1 letter diff): "it matters" → "you matter"
        'are importanță',
        'De ce are importanță',
        // 2026-06-14 Sunday meeting fixes
        // "Satanei" (of Satan) → STT produces "Safari" → Google outputs "Safari's lies"
        'Satanei',
        // "paragraful" → STT produces "graful" → Google outputs "graph N" instead of "paragraph N"
        'paragraful',
        // "congregația creștină" → STT produces "combinația creștină" → "Christian combination"
        'congregația creștină',
        // "cei unși" (the anointed ones) → STT produces "cei învinși" (the defeated) — total meaning reversal
        'cei unși',
        // "exprimată" (expressed) → STT produces "estimată" (estimated) in Scripture citation context
        'exprimată',
        // "numit" (called/named) → STT produces "neumit" (non-word) before "Armageddon"
        'numit Armageddon',
        // Brother's name — STT adds spurious 't': "Norbi" → "Norbit"
        'Norbi',
        // "vărul de minciuni" (veil of lies) — "vărul" alone sounds like "cousin"; phrase form is safer
        'vărul de minciuni',
        // 2026-07-19 Sunday meeting fixes
        // "sens"/"sensul" (meaning/purpose) → STT mishears as "sexi"/"sex" when isolated
        'sens',
        'sensul',
        // "mediteze" (to meditate) → STT produces "editeze" (to edit)
        'mediteze',
        'medităm',
        // "fierul roșu" (red-hot iron, biblical branding idiom) → STT produces "eroul roșu" (red hero)
        'fierul roșu',
        // "spiritul sfânt" — phrase form guards against "lui sfânt" fragment producing "holy shit"
        'spiritul sfânt',
        'spiritului sfânt',
        // "Cântarea N" — song/hymn number announcements; STT garbles to unrelated words
        'Cântarea',
        // "neînțelept" (unwisely) — STT drops "ne-" prefix, producing "wisely" (opposite meaning)
        'neînțelept',
        // 2026-07-23 Thursday meeting fixes
        // "idolatrie" (idolatry) → STT hears "izolație" (isolation) — completely different meaning
        'idolatrie',
        // "olarul" (the potter, Jer 18/19 imagery) → STT hears "molarul" (the molar tooth)
        'olarul',
        // "compasiune" (compassion) → STT hears "compozitor" (composer)
        'compasiune',
        // "biruit lumea" (conquered the world, John 16:33) → STT hears "vinzi" (sell)
        'biruit lumea',
        // "capitolele" (chapters) → STT hears "cai" (horses) → "54 horses"
        'capitolele',
        // 2026-07-24 deep-dive fixes
        // Biblical names in the Shadrach/Meshach/Abednego account — STT hears "Mihail" for "Mișael"
        'Mișael',
        'Hanania',
        'Azaria',
        // "să imităm" (to imitate) → STT hears "să emităm" (to broadcast/emit)
        'să imităm',
        // "neclintiți" (steadfast/unwavering) → STT garbles to "neplinind" (unfulfilled)
        'neclintiți',
        // 2026-07-26 Sunday meeting fixes
        // "instruire suplimentară" (additional training/education) → STT hears "insulina" → "insulin"
        // or "Insula iubirii" (Love Island TV show) — multi-word phrases required per hint policy
        'instruire suplimentară',
        'instruire superioară',
        'studii superioare',
        'cursuri de formare profesională',
        'instruire vocațională',
        // "îngrijorări" (worries/anxieties) → STT hears "înjurări" (swearing/profanity)
        'îngrijorări',
        'îngrijorare',
        // "pacea lui Dumnezeu" (peace of God, Phil 4:7) → STT hears "fața lui Dumnezeu" (face of God)
        'pacea lui Dumnezeu',
        // "a doua Regi" (2 Kings) → STT hears "a doua reci" (second cold)
        'a doua Regi',
        // "Regatul" (the Kingdom) → STT drops capital/context; multi-word form safer
        'Regatul lui Dumnezeu',
        'Regatul cerurilor',
        // "pionierat" (pioneering/full-time ministry) → STT garbles to unrelated words
        // (2026-09-26 session: STT produced "pianul aluatul" and "Serviciul Rutier" for this word
        // twice in the same passage; see also the multi-word "pionier"/"persecuție" hints above)
        'pionierat',
        'pionieratul',
        'pionieră',
        'serviciul cu timp integral',
        // 2026-09-06 Sunday meeting fix
        // "prezise" (foretold) → STT hears "trezise" (awakened) — 1-letter p/t confusion
        // (Bible appendix B9 title: "puterile mondiale prezise de Daniel" → "world powers awakened by Daniel")
        'prezise de Daniel',
        'puterile mondiale prezise de Daniel',
        // 2026-11-19 Thursday meeting (Judges 4 — Jael; "frații inactivi"). Every name below was
        // misheard throughout the Bible study: Iael → "ea el"/"Air"/"Talia el", Barac → "hut",
        // Debora → "Horus", Armaghedon → "Armand"/"Market"/"pharmacy", cort → "body"/"harbor",
        // țăruș → "kiss"/"parrot", inactiv → "active"/"negative" (meaning inverted).
        'Iael',
        'lui Iael',
        'Sisera',
        'lui Sisera',
        'Barac',
        'Debora',
        'profetesa Debora',
        'Heber kenitul',
        'soțul lui Iael',
        'Iabin regele',
        'regele Hațorului',
        'Rahav',
        'Armaghedon',
        'Armaghedonul',
        'războiul de la Armaghedon',
        'Meghido',
        'în cortul ei',
        'intrarea cortului',
        'țărușul de cort',
        'un țăruș de cort',
        'frații inactivi',
        'frații noștri inactivi',
        'o soră inactivă',
        'un frate inactiv',
        'celor inactivi',
        'mărturie informală',
        'campania specială',
        'în Psalmul',
        'Iehova este atotputernic',
        'cartea Plângerile',
        'cartea Judecători',
        'broșura Iubește oamenii',
        'studiul biblic al congregației',
        'bătrân de congregație',
        'bătrânii de congregație',
        // 2026-11-22 Sunday meeting (public talk on prophecy; Watchtower study on translation work).
        // Misheard: Țefania → "înțefania" (book dropped), Meșec → "am eșecului", Iacov → "Iancu",
        // ziduri → "riduri" ("wrinkle-free"), iudeul → "yode ul", lumii noi → "luminoi",
        // ebraice → "braice", Turnul Babel → "tonul Babel"/"Tudor Body", Foto-Drama → "fototerama".
        'Țefania',
        'Gog din țara lui Magog',
        'Meșec',
        'Meșecului',
        'Tubal',
        'Tubalului',
        'așezări fără ziduri',
        'Dumnezeul lui Iacov',
        'Dumnezeului lui Iacov',
        'Zaharia',
        'unui iudeu',
        'Traducerea lumii noi',
        'Scripturile ebraice',
        'Turnul Babel',
        'Foto-Drama Creațiunii',
        'ziua mâniei lui Iehova',
        // 2026-11-26 review. Misheard: Ghedeon → "ghidon"/"edeon"/"dedon" (a dozen forms),
        // nestemate spirituale → "blestemate spirituale" ("spiritual curses"), Plângerile →
        // "înfrângerile" ("defeats"), închinarea curată → "Clara curată", madianiții → "nadianis",
        // Alzheimer and efraimiții → unrelated words.
        'Ghedeon',
        'lui Ghedeon',
        'madianiții',
        'madianiților',
        'nestemate spirituale',
        'Plângerile capitolul',
        'închinarea curată',
        'închinării curate',
        'Alzheimer',
        'efraimiții',
        'Zebah și Țalmuna',
        // 2026-12-03 meeting (Ezekiel overview; Judges 11 / 1 Samuel; JW Library update).
        // Bible names and places — single-token proper nouns per the exception above.
        'Iefta',            // heard as "ied", "el dar"
        'lui Iefta',
        'fiica lui Iefta',
        'Galaad',           // heard as "Galați" (a Romanian city) → "Galatia"
        'bătrânii din Galaad',
        'amoniți',          // heard as "amoniki"
        'amoniților',
        'Nebucadnețar',     // heard as "nebucranețar"
        'heruvimi',         // heard as "Ferroli"
        'heruvimii',
        'Matei și Marcu',   // heard as "Matei Marta"; bare 'Marcu' (a common first name) would pull 'Marta' towards it
        'Evanghelia lui Marcu',
        'cartea lui Marcu',
        'cartea Ezechiel',  // bare 'Ezechiel' is hinted, yet heard as "este chel" → "is bald"
        'Domnul Suveran Iehova', // heard as "domnul suveran eu Hora"
        // Ezekiel 1 "heavenly chariot" — heard as "cardul ceresc", "nucar ceresc", "Karcher"
        'carul ceresc',
        'carul ceresc al lui Iehova',
        'un car ceresc',
        // "tabernacol" heard as "taverna porcului", "ca bernacol" → "pig tavern", "barnacle".
        // Rare, distinctive 4-syllable noun, so early-commit risk is low (cf. 'încurajare').
        'tabernacol',
        'tabernacolul',
        'tabernacolului',
        'la tabernacol',
        // JW terms — "Corpul de Guvernare" heard as "focului de jucătoare" → "fire of players";
        // the app name heard as "jb librărie", "JW live", "JW Life Care"
        'Corpul de Guvernare',
        'Corpului de Guvernare',
        'membru al Corpului de Guvernare',
        'JW Library',
        'aplicația JW Library',
        'aplicației JW Library',
        // 2026-12-17 meeting (neutrality talk; 1 Samuel 3). Heard as "Piața de creștin" ("Christian
        // Square"), "șatrag meșac și a beat nego", "ohni", "asta miel", "tavernator", "siloz".
        'Viața de creștin',
        'Șadrac',
        'Meșac',
        'Abed-Nego',
        'Hofni și Fineas',
        'întâi Samuel',
        'tabernacolul din Șilo',
        'serviciu sacru',
        'neutralitatea creștină',
        'Hofni',
        'Șilo',
        'marele preot Eli',   // heard as "Elly", "Ellie", "ely"
        'marelui preot Eli',
        'fiii lui Eli',
        // 2026-12-20 meeting. Heard as "târg de tortură", "spiritul stâng", "a irigatului", "Cola lui".
        'stâlpul de tortură',
        'vestitori ai Regatului',
        'colaboratori ai lui Dumnezeu',
        'discipoli ai lui Isus',
        'în pofida persecuției',
        // 2026-12-24 meeting. Heard as "filme pentru" (Philippians 4:6, 7), "episodul" (Exodus 12),
        // "în duș în adevăr" ("worship in the shower").
        'Filipeni',
        'Exodul',
        'în duh și în adevăr',
    ];

    // Helper function to update last activity time
    function updateActivity() {
        lastActivityTime = Date.now();

        // Clear existing inactivity timer
        if (inactivityTimer) {
            clearTimeout(inactivityTimer);
        }

        // Set new inactivity timer
        if (sessionActive) {
            inactivityTimer = setTimeout(() => {
                const inactiveMinutes = Math.floor((Date.now() - lastActivityTime) / 60000);
                logger.warn('Session timeout due to inactivity', {
                    clientId,
                    inactiveMinutes,
                    translationCount
                });

                sessionActive = false;
                cleanupStream();

                socket.emit('session-timeout', {
                    message: `Session stopped due to ${Math.floor(INACTIVITY_TIMEOUT_MS / 60000)} minutes of inactivity`,
                    inactiveMinutes
                });
            }, INACTIVITY_TIMEOUT_MS);
        }
    }

    // Helper function to clean up stream properly
    function cleanupStream() {
        isRestarting = false; // Cancel any pending auto-restart
        streamGeneration++; // Invalidate any in-flight translation from the torn-down stream
        translationInFlight = false; // Reset so new sessions aren't blocked
        pendingTranslationQueue = []; // Discard any deferred translations
        lastInterimText = ''; // BUG-13: prevent stale pause-timer retranslation after restart
        clearDrainState();
        audioBufferDuringRestart = []; // Audio of an ended session must not open the next one
        replayedChunks = 0;

        // Cancel proactive stream duration timer
        if (streamDurationTimer) {
            clearTimeout(streamDurationTimer);
            streamDurationTimer = null;
        }

        // Cancel any pending restart timeout
        if (restartTimeout) {
            clearTimeout(restartTimeout);
            restartTimeout = null;
        }

        if (recognizeStream) {
            try {
                // Remove all event listeners to prevent memory leaks
                recognizeStream.removeAllListeners('error');
                recognizeStream.removeAllListeners('end');
                recognizeStream.removeAllListeners('close');
                recognizeStream.removeAllListeners('data');
                recognizeStream.removeAllListeners('pipe');
                recognizeStream.removeAllListeners('unpipe');
                // A stream still finishing can fail later; without a listener that is an uncaught error.
                recognizeStream.on('error', () => {});

                // End the stream if it's still writable
                if (recognizeStream.writable) {
                    recognizeStream.end();
                }

                recognizeStream = null;
            } catch (error) {
                logger.error('Error cleaning up stream', {
                    clientId,
                    error: error.message
                });
                recognizeStream = null;
            }
        }
    }

    function clearDrainState() {
        isDraining = false;
        clearTimeout(drainTimer);
        clearTimeout(drainPollTimer);
        drainTimer = null;
        drainPollTimer = null;
    }

    /**
     * Restart before Google's stream limit without losing speech.
     *
     * Dropping the old stream at once (as before v244) also dropped everything it had heard but not
     * yet shown: up to 15 s of speech every ~5 minutes. Instead, close only the sending side so
     * Google returns the final text for all audio it received, show that, then open the new stream.
     * Audio that arrives meanwhile is buffered and sent to the new stream.
     */
    function beginPlannedRestart(reason) {
        if (!sessionActive || isRestarting || isDraining || !recognizeStream) return;
        logger.info('⏰ Planned stream restart', { clientId, reason, streamAgeMs: Date.now() - streamStartedAt });
        isDraining = true;
        if (streamDurationTimer) {
            clearTimeout(streamDurationTimer);
            streamDurationTimer = null;
        }
        drainTimer = setTimeout(() => {
            logger.warn('⚠️ Old stream did not finish in time - restarting anyway', { clientId });
            finishPlannedRestart();
        }, PLANNED_RESTART_TIMEOUT_MS);
        try {
            recognizeStream.end();
        } catch (error) {
            logger.warn('Could not close the old stream cleanly', { clientId, error: error.message });
            finishPlannedRestart();
        }
    }

    // The old stream has delivered everything; let its last translation reach the screen first.
    function waitForLastTranslation() {
        if (!isDraining || drainPollTimer) return;
        // Speech recognition is done; give the translation its own time, not what is left of the drain's.
        clearTimeout(drainTimer);
        drainTimer = setTimeout(finishPlannedRestart, LAST_TRANSLATION_TIMEOUT_MS);
        const check = () => {
            drainPollTimer = null;
            if (!isDraining) return;
            if (translationInFlight || pendingTranslationQueue.length > 0) {
                drainPollTimer = setTimeout(check, 25);
            } else {
                finishPlannedRestart();
            }
        };
        check();
    }

    function finishPlannedRestart() {
        if (!isDraining) return;
        clearDrainState();
        // The pause timer would show the old stream's last words again on the new stream.
        if (restartStreamTimer) {
            clearTimeout(restartStreamTimer);
            restartStreamTimer = null;
        }
        lastInterimText = '';
        scheduleAutoRestart(); // sets isRestarting synchronously, so buffering continues without a gap
    }

    // Helper function to schedule auto-restart (prevents code duplication)
    // Guards against double-fire from both 'end' and 'close' events
    function scheduleAutoRestart() {
        if (!sessionActive || isRestarting) {
            recognizeStream = null; // Still clear stale reference
            return; // Already restarting or session ended
        }

        isRestarting = true;
        clearDrainState();

        // Cancel any pending restart timeout
        if (restartTimeout) {
            clearTimeout(restartTimeout);
            restartTimeout = null;
        }

        restartAttempts++;

        if (restartAttempts > MAX_RESTART_ATTEMPTS) {
            logger.error('❌ Maximum restart attempts exceeded', {
                clientId,
                attempts: restartAttempts
            });
            sessionActive = false;
            isRestarting = false;
            cleanupStream();
            socket.emit('recognition-error', {
                message: 'Stream restarted too many times. Please refresh the page and try again.',
                code: 'MAX_RESTARTS_EXCEEDED'
            });
            return;
        }

        logger.info('🔄 Auto-restarting stream...', {
            clientId,
            attempt: restartAttempts,
            maxAttempts: MAX_RESTART_ATTEMPTS
        });

        // Remove listeners from old stream BEFORE nulling it.
        // Without this, the dying stream fires 'end'/'close' AFTER the new stream starts,
        // triggering scheduleAutoRestart() again on the healthy new stream — killing it.
        // This cascade caused Audio Timeout every 10s after any silence period.
        if (recognizeStream) {
            try {
                recognizeStream.removeAllListeners('error');
                recognizeStream.removeAllListeners('end');
                recognizeStream.removeAllListeners('close');
                recognizeStream.removeAllListeners('data');
                // After stripping listeners, attach a silent no-op error handler.
                // Duplexify/_destroy fires a second 'error' event asynchronously during
                // stream teardown (via process.processTicksAndRejections). Without this,
                // that deferred error has no listener → uncaught → process crash.
                recognizeStream.on('error', () => {});
            } catch (e) { /* ignore */ }
        }
        recognizeStream = null;
        streamGeneration++; // Teardown: invalidate in-flight translations NOW, not later in
                            // createRecognitionStream (which runs on a setTimeout(0) macrotask) —
                            // otherwise a sub-ms Translate resolve could slip through this window.
        translationInFlight = false; // BUG-21: prevent deadlock if translation was mid-flight at restart
        pendingTranslationQueue = []; // Discard queued translations — stale after stream restart

        restartTimeout = setTimeout(() => {
            restartTimeout = null;
            if (sessionActive && isRestarting) {
                // isRestarting cleared inside createRecognitionStream after buffer flush (TOCTOU fix)
                createRecognitionStream(currentLanguage, targetLanguage, translationInterval, currentMode, true)
                    .catch((error) => {
                        logger.error('Failed to restart stream', { clientId, error: error.message });
                        isRestarting = false; // Clear on error so audio stops buffering
                    });
            } else {
                isRestarting = false;
            }
        }, 0); // No delay - restart immediately
    }


    /**
     * Full-text translation with LCP extraction (v160).
     *
     * Sends the full STT transcript to Google Translate for maximum context quality,
     * then extracts only the new (unemitted) portion using word-level LCP matching.
     *
     * KEY FIX vs v155: committedTranslation = translatedFull (not += emitted),
     * so each subsequent LCP match compares the whole previous full translation —
     * eliminating the divergence cascade that broke v150–v156.
     *
     * v234: extraction returns the new tail, '' (nothing new — no emit, baseline kept), or null
     * (unrelated/fresh utterance — aligned fallback, else the full translation is emitted).
     * Isolated chunks are never translated.
     *
     * @param {string} fullText - Full STT transcript for this utterance
     * @param {Object} decision - Decision object from shouldTranslate()
     * @param {boolean} clearInterim - If true, clear lastInterimText after a complete translation
     */
    async function performTranslation(fullText, decision, clearInterim = false) {
        const newText = (decision.newText || '').trim();
        if (!newText) {
            logger.info('⏭️ Approved but empty newText - skipping emit', { clientId, reason: decision.reason });
            translationInFlight = false; // Clear flag set by caller (drain) so future translations aren't blocked
            return;
        }

        // translationInFlight is set by the caller before the async gap (RC-4 fix).
        // performTranslation must not set it again — the finally block clears it.
        // Capture the stream generation at dispatch so we can detect a restart that
        // happened while we were awaiting the (slow) Google Translate call.
        const myGeneration = streamGeneration;
        try {
            // ── Step 1: Translate the FULL current transcript for maximum context ──
            // Race against a timeout to prevent hangs if Google Translate API stalls
            // Source repairs for the MT call, by language; post-processing still gates on fullText.
            const spokenLang = currentLanguage.split('-')[0];
            const mtSource = spokenLang === 'ro' ? normalizeSourceForMT(fullText.trim())
                : spokenLang === 'fr' ? repairFrench(fullText.trim())
                    : fullText.trim().replace(/\bGil+iad\b/g, 'Gilead'); // as speech recognition writes it
            const translatedFull = await Promise.race([
                translateWithRetry(mtSource, targetLanguage, currentLanguage, clientId,
                    audience.greetingFor(mtSource, currentLanguage, targetLanguage)),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error(`Translation timeout after ${TRANSLATION_TIMEOUT_MS}ms`)), TRANSLATION_TIMEOUT_MS)
                )
            ]);

            // ── Stale-generation guard ──
            // If the stream was restarted/torn down while this translation was awaiting
            // the API, its committedTranslation/lastFullTranslation have been reset for a
            // new stream. Writing this old result would corrupt the new stream's LCP state
            // and emit an out-of-order line to the live audience. Discard it. (finally still
            // clears translationInFlight and drains any current-generation queued work.)
            if (myGeneration !== streamGeneration) {
                logger.info('🗑️ Discarding stale translation from a previous stream generation', {
                    clientId,
                    dispatchedGen: myGeneration,
                    currentGen: streamGeneration
                });
                return;
            }

            logger.debug('🔤 Full-text translation', {
                clientId,
                fullTextWords: fullText.trim().split(/\s+/).length,
                newTextWords: newText.split(/\s+/).length,
                hasCommitted: !!committedTranslation,
                committedWords: committedTranslation ? committedTranslation.split(/\s+/).length : 0
            });

            // ── Step 2: Extract only the NEW portion via word-level LCP ──
            let emitted = null;
            let usedLCP = false;
            let usedAlignment = false;
            let nothingNew = false;
            let resentWords = 0; // Words of `emitted` that stand where already shown words stood

            // What was shown for an earlier utterance is not a prefix of this one: diffing against it
            // could cut words that merely look alike.
            if (committedTranslation && committedUtteranceId === decision.utteranceId) {
                const tail = extractByWordLCP(translatedFull, committedTranslation);
                if (tail === '') {
                    // The new translation continues what was already shown and adds nothing
                    // (e.g. the final result repeats the last interim). Emitting the full text
                    // here re-sent ~1000 chars on 2026-11-15 (row 239).
                    nothingNew = true;
                    usedLCP = true;
                    logger.info('⏭️ Translation adds nothing beyond what was shown — skipping emit', { clientId, reason: decision.reason });
                } else if (tail) {
                    emitted = tail;
                    usedLCP = true;
                    logger.debug('✂️ LCP extraction succeeded', { clientId, tailWords: tail.split(/\s+/).length });
                } else {
                    // Below the 75% bar usually means Google reworded the end of a short,
                    // already-shown segment. Re-emitting in full shows it to the audience twice,
                    // so take the aligned tail when the source word counts corroborate it.
                    const aligned = extractByAlignmentFallback(translatedFull, committedTranslation, fullText, newText);
                    if (aligned) {
                        emitted = aligned;
                        usedAlignment = true;
                        logger.info('🧩 LCP below threshold — emitting aligned tail (duplicate avoided)', {
                            clientId,
                            committedPreview: committedTranslation.substring(0, 60),
                            tailPreview: aligned.substring(0, 60)
                        });
                    } else {
                        logger.info('⚠️ LCP extraction failed (<75% match) — emitting full translation', {
                            clientId,
                            committedPreview: committedTranslation.substring(0, 60),
                            fullPreview: translatedFull.substring(0, 60)
                        });
                    }
                }
            } else {
                // First translation of this utterance — emit entire full translation
                emitted = translatedFull.trim();
                usedLCP = true;
            }

            // ── Fallback: LCP failed — emit full translation (full context preserved) ──
            // v127 behavior: never translate chunks in isolation. A decontextualized chunk
            // translation loses grammatical context and produces broken English.
            if (!emitted && !nothingNew) {
                emitted = translatedFull.trim();
            }
            if (committedTranslation && committedUtteranceId === decision.utteranceId && emitted) {
                const count = text => text.trim().split(/\s+/).length;
                resentWords = Math.max(0, count(committedTranslation) - (count(translatedFull) - count(emitted)));
            }
            if (nothingNew) emitted = ''; // post-processing below is a no-op on '' and the empty-emit guard skips it

            // ── KEY FIX: committedTranslation = translatedFull (not += emitted) ──
            // This prevents the divergence cascade that broke v150-v156:
            // each subsequent LCP starts from the WHOLE previous full translation.
            // When nothing new was emitted keep the text that was actually shown: advancing it
            // would bury any source words MT absorbed or dropped, and no later diff could show them.
            if (!nothingNew) {
                committedTranslation = translatedFull;
                committedUtteranceId = decision.utteranceId;
                lastFullTranslation = translatedFull;
            } else if (newText.split(/\s+/).length >= 4) {
                logger.warn('Translation added nothing for a multi-word delta; kept previous baseline', {
                    clientId, newTextWords: newText.split(/\s+/).length
                });
                // These words were never shown; only the event log records them (no translation row).
                billingDb.logEvent({ clientId, kind: 'speech_skipped', detail: newText });
            }

            // ── Step 3: Post-processing ──
            // Language-aware: applyTermMappings and source-aware fixes assume
            // Romanian source. Only apply them for ro→* translations.
            // verifyReligiousTerms has its own internal guard (targetLang === 'ro').
            // preserveSourceNumbers runs for Romanian speech only: Google converts how other languages write numbers
            // (144,000 or 144 000 → 144.000) and their order ("au verset 4 de Révélation 21" → "Revelația 21, versetul 4").
            const sourceLangBase = currentLanguage.split('-')[0];
            if (sourceLangBase === 'ro') {
                emitted = applyTermMappings(emitted, fullText);
            }
            emitted = verifyReligiousTerms(emitted, sourceLangBase === 'fr' ? repairFrench(fullText) : fullText, targetLanguage, sourceLangBase);
            // Compare with the repaired source, which is what MT saw; the raw one would undo number repairs.
            if (sourceLangBase === 'ro') {
                emitted = preserveSourceNumbers(normalizeSourceForMT(newText), emitted);
            }
            emitted = preserveDates(newText, emitted);
            if (targetLanguage.split('-')[0] === 'en') {
                emitted = cleanEnglishOutput(emitted, sourceLangBase === 'ro');
            }

            // Single-word fallback translation (Romanian source only — keys are Romanian words)
            if (sourceLangBase === 'ro') {
                const normalizedSource = newText.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                const normalizedEmitted = emitted.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                if (normalizedSource === normalizedEmitted && FALLBACK_TRANSLATIONS[normalizedSource]) {
                    emitted = FALLBACK_TRANSLATIONS[normalizedSource];
                }
            }

            // Update source tracking
            lastTranslationTime = Date.now();

            if (!emitted) {
                if (!nothingNew) logger.info('⏭️ Empty translation result - skipping emit', { clientId });
            } else {
                const isDuplicate = translationRules.isTranslationDuplicate(emitted, resentWords);

                if (isDuplicate) {
                    logger.info('🚫 POST-TRANSLATION DUPLICATE detected - skipping emit', {
                        clientId,
                        emittedPreview: emitted.substring(0, 200)
                    });
                }

                translationRules.recordTranslatedOutput(emitted);

                if (!isDuplicate) {
                    const acRaw = (accumulatedText ? accumulatedText + ' ' : '') + emitted;
                    accumulatedText = acRaw.length > 1000 ? acRaw.slice(-1000) : acRaw;
                    translationCount++;

                    logger.info('✅ Translation completed', {
                        clientId,
                        reason: decision.reason,
                        confidence: decision.confidence,
                        method: usedLCP ? 'full+lcp' : (usedAlignment ? 'full+aligned' : 'full+lcp_failed'),
                        newContent: emitted.substring(0, 200),
                        sourceText: newText.substring(0, 200),
                        count: translationCount,
                        isComplete: decision.isComplete
                    });

                    translationRules.recordTranslation(fullText, emitted);

                    echoDetector.shown(emitted);
                    socket.emit('translation-result', {
                        original: newText,
                        translated: emitted,
                        accumulated: accumulatedText,
                        count: translationCount,
                        isInterim: !decision.isComplete,
                        reason: decision.reason
                    });

                    // Persist to translation_log for debugging (fire-and-forget)
                    billingDb.logTranslation({
                        sessionId: clientId,
                        clientId: clientId,
                        sourceText: newText,
                        translatedText: emitted,
                        sourceLanguage: currentLanguage,
                        targetLanguage: targetLanguage,
                        reason: decision.reason,
                        appVersion: APP_VERSION
                    }).catch(() => {}); // Non-fatal

                    restartAttempts = 0;
                }
            }

            // Clear interim text after a complete result (main handler only)
            if (clearInterim && decision.isComplete) {
                lastInterimText = '';
            }

        } catch (error) {
            // Don't surface an error for a translation whose stream was already
            // restarted — the new stream is fine; a spurious error banner would
            // just be noise.
            if (myGeneration === streamGeneration) {
                logger.error('Translation error', {
                    clientId,
                    reason: decision.reason,
                    error: error.message
                });
                socket.emit('translation-error', {
                    message: error.message
                });
            } else {
                logger.info('Suppressing translation error from a superseded stream generation', {
                    clientId, error: error.message
                });
            }
        } finally {
            // Generation-gate the mutex/queue handling. If this completion belongs to a
            // superseded generation, cleanupStream()/scheduleAutoRestart() have ALREADY
            // reset translationInFlight and pendingTranslationQueue for the new stream —
            // and a legitimate new-generation translation may be in flight right now.
            // A stale completion must not clear that mutex or drain the new queue, or two
            // same-generation translations could run concurrently and clobber
            // committedTranslation. (Not gating this reintroduces the exact race the
            // generation guard exists to prevent.)
            if (myGeneration === streamGeneration) {
                translationInFlight = false;
                // Drain one item from the pending queue (each item re-enters this finally,
                // so the whole queue is processed in order without recursion depth growing).
                if (pendingTranslationQueue.length > 0 && sessionActive) {
                    const { transcript: pt, decision: pd } = pendingTranslationQueue.shift();
                    logger.info('▶️ Running deferred pending translation', {
                        clientId,
                        preview: pt.substring(0, 60),
                        remaining: pendingTranslationQueue.length
                    });
                    translationInFlight = true;
                    performTranslation(pt, pd, true).catch(err => {
                        logger.error('Deferred translation error', { clientId, error: err.message });
                    });
                }
            }
        }
    }

    // Extract stream creation logic into separate function (fixes recursive event emission)
    async function createRecognitionStream(sourceLanguage, targetLang, interval, mode = 'talks', isRestart = false) {
        try {
            currentLanguage = sourceLanguage;
            targetLanguage = targetLang;
            translationInterval = interval;
            const intervalMs = translationInterval;

            // Only reset counters on initial start, not on auto-restart
            if (!isRestart) {
                accumulatedText = '';
                translationCount = 0;
                restartAttempts = 0; // Reset restart counter on new session
            }
            // Always reset LCP state on any restart (auto or manual).
            // Google STT starts a fresh transcript accumulation on every new stream,
            // so committedTranslation from the previous stream is always stale and
            // will cause every LCP extraction to fail until it's cleared.
            committedTranslation = '';
            lastFullTranslation = '';
            streamGeneration++; // New LCP generation — discard translations still in flight from the old stream
            // Starting a new generation makes any in-flight translation stale, so no one owns
            // the mutex/queue anymore. Reset them here so createRecognitionStream is
            // self-consistent — otherwise a caller that reaches here without going through
            // cleanupStream()/scheduleAutoRestart() (which do the reset) could leave a stale
            // in-flight translation's gen-gated finally unable to clear translationInFlight,
            // deadlocking all future translations for the connection.
            translationInFlight = false;
            pendingTranslationQueue = [];

            // Reset rules engine dedup state on stream restart to prevent
            // legitimate new-stream phrases from being suppressed as duplicates
            // of pre-restart content.
            if (translationRules) {
                translationRules.resetForNewUtterance();
            }

            sessionActive = true;
            updateActivity(); // Start inactivity timer

            logger.info('🎤 Starting speech recognition stream', {
                clientId,
                sourceLanguage: currentLanguage,
                targetLanguage,
                receivedInterval: translationInterval,
                finalIntervalMs: intervalMs
            });

            const request = {
                config: {
                    encoding: 'LINEAR16',
                    sampleRateHertz: 48000,
                    languageCode: currentLanguage,
                    enableAutomaticPunctuation: true,
                    model: 'latest_long',
                    useEnhanced: true,
                    maxAlternatives: 1,
                    enableWordTimeOffsets: false,
                    enableWordConfidence: false,
                    enableSpeakerDiarization: false,
                    // Only send Romanian phrase hints when source language is Romanian.
                    // For other languages these hints are irrelevant noise that wastes
                    // the phrase hints budget and could interfere with recognition.
                    speechContexts: currentLanguage.startsWith('ro') ? [
                        {
                            phrases: STT_PHRASE_HINTS,
                            boost: 10  // 10 = midpoint; 20 (max) explicitly increases false positives per Google docs
                        }
                    ] : []
                },
                interimResults: true,
                singleUtterance: false
            };

            if (!isRestart) geminiFailures = 0;
            // One more chance: a single new failure goes straight back to Google Speech.
            if (geminiFailures >= MAX_GEMINI_FAILURES && Date.now() - geminiFallbackAt > GEMINI_RETRY_MS) {
                geminiFailures = MAX_GEMINI_FAILURES - 1;
            }
            const useGemini = GEMINI_STT_ENABLED && geminiFailures < MAX_GEMINI_FAILURES;
            logger.info('🎙️ Speech engine', { clientId, engine: useGemini ? GEMINI_STT_MODEL : 'google-v1' });
            recognizeStream = (useGemini
                ? new GeminiSttStream({ apiKey: GEMINI_API_KEY, languageCode: currentLanguage, url: process.env.GEMINI_STT_URL, isEcho: text => voiceAudible() && echoDetector.matches(text) })
                : speechClient.streamingRecognize(request))
                .on('error', (error) => {
                    if (error.geminiFailure) {
                        // The voice is paused after an echo, so one a minute is not Gemini's failure.
                        const firstEcho = error.echo && Date.now() - lastEchoRestart > 60000;
                        if (error.echo) lastEchoRestart = Date.now();
                        if (!firstEcho) geminiFailures++;
                        // Audio the failed session never sent goes first to the next one.
                        audioBufferDuringRestart.unshift(...error.unsentAudio);
                        replayedChunks += error.unsentAudio.length;
                        const fallback = geminiFailures >= MAX_GEMINI_FAILURES;
                        if (fallback) geminiFallbackAt = Date.now();
                        logger.warn('Gemini speech stream failed', { clientId, error: error.message, geminiFailures, fallback });
                        billingDb.logEvent({ clientId, kind: 'stt_error', detail: `${error.message}${fallback ? ' - using Google Speech from here' : ''}` });
                        isDraining = true; // let the translation of the last words finish, then restart
                    }
                    if (isDraining) {
                        logger.warn('Old stream failed while finishing', { clientId, error: error.message });
                        waitForLastTranslation();
                        return;
                    }
                    const errorCode = error.code ? String(error.code) : '';
                    logger.error('Speech recognition error', {
                        clientId,
                        error: error.message,
                        code: error.code,
                        errorCode,
                        stack: error.stack
                    });

                    // Check if this is a stream timeout error (305 seconds exceeded)
                    // gRPC codes: 11 = OUT_OF_RANGE, 4 = DEADLINE_EXCEEDED
                    const isStreamTimeout = error.code === 11 ||
                                          error.code === 4 ||
                                          error.message.includes('maximum allowed stream duration') ||
                                          error.message.includes('Exceeded maximum allowed stream duration');
                    // Routine ~305 s stream-limit errors are expected; record only real failures.
                    if (!isStreamTimeout) billingDb.logEvent({ clientId, kind: 'stt_error', detail: `${error.code ?? ''} ${error.message || ''}` });

                    // "Audio Timeout" means Google got no audio for ~10s (silence: prayer, song, break).
                    // This is NOT a real error — reset the restart counter so silence never kills the stream.
                    // Checked independently of isStreamTimeout: if Google ever changes the gRPC code for
                    // this error, it would previously have been emitted as a client error instead of restarted.
                    const isAudioTimeout = error.message.includes('Audio Timeout') ||
                                          error.message.includes('Long duration elapsed without audio');

                    if (isAudioTimeout && sessionActive) {
                        consecutiveAudioTimeouts++;
                        logger.info('🔇 Audio timeout (silence detected)', { clientId, consecutiveAudioTimeouts });
                        if (consecutiveAudioTimeouts >= 5) {
                            // Sustained silence storm — stop restarting, notify client.
                            // Without this cap, restartAttempts resets to 0 on each timeout,
                            // so MAX_RESTART_ATTEMPTS is never reached and the loop runs forever.
                            consecutiveAudioTimeouts = 0;
                            sessionActive = false;
                            cleanupStream();
                            socket.emit('recognition-error', {
                                message: 'No audio received for an extended period. Tap Stop and Start to resume.',
                                code: 'SUSTAINED_AUDIO_TIMEOUT'
                            });
                        } else {
                            restartAttempts = 0; // Silence is not a failure; don't count toward max
                            // Let the client distinguish "genuinely quiet" from "stream is restarting" —
                            // otherwise the UI shows a stuck "Waiting for speech..." even while the mic
                            // is picking up real audio that isn't reaching Google in time (e.g. a weak
                            // mobile connection). See 2026-09-26 session: 39 restarts in one meeting.
                            socket.emit('stream-reconnecting', { clientId });
                            scheduleAutoRestart();
                        }
                    } else if (isStreamTimeout && sessionActive) {
                        logger.info('🔄 Stream timeout detected, auto-restarting...', { clientId });
                        socket.emit('stream-reconnecting', { clientId });
                        scheduleAutoRestart();
                    } else {
                        // Only emit error for non-timeout errors
                        socket.emit('recognition-error', {
                            message: error.message,
                            code: error.code
                        });
                    }
                })
                .on('foreign', (removed) => {
                    logger.info('🧹 Left out: not Romanian speech', { clientId, removed: removed.join(' | ').substring(0, 300) });
                    if (!sessionActive || !voiceAudible() || !removed.some(text => echoDetector.isEcho(text))) return;
                    logger.warn('🔁 The spoken English is reaching the microphone', { clientId });
                    billingDb.logEvent({ clientId, kind: 'voice_echo', detail: removed.join(' | ') });
                    socket.emit('voice-echo');
                })
                .on('end', () => {
                    if (isDraining) return waitForLastTranslation();
                    logger.warn('⚠️ Recognition stream ended by Google Cloud', { clientId });
                    if (sessionActive) socket.emit('stream-reconnecting', { clientId });
                    scheduleAutoRestart();
                })
                .on('close', () => {
                    if (isDraining) return waitForLastTranslation();
                    logger.warn('⚠️ Recognition stream closed by Google Cloud', { clientId });
                    if (sessionActive) socket.emit('stream-reconnecting', { clientId });
                    scheduleAutoRestart();
                })
                .on('pipe', () => {
                    logger.debug('📡 Stream pipe event', { clientId });
                })
                .on('unpipe', () => {
                    logger.debug('📡 Stream unpipe event', { clientId });
                })
                .on('data', async (data) => {
                    consecutiveAudioTimeouts = 0; // Real data received — silence storm ended
                    if (useGemini && Date.now() - streamStartedAt > GEMINI_HEALTHY_MS) geminiFailures = 0;

                    const result = data.results[0];
                    if (!result) return;

                    const alternative = result.alternatives[0];
                    const transcript = alternative.transcript || '';

                    // Hot path: fires several times/sec during speech. Keep at debug and
                    // avoid JSON.stringify of the whole result object (CPU + log-size cost).
                    logger.debug('📥 GOOGLE CLOUD DATA EVENT', {
                        clientId,
                        resultsLength: data.results?.length,
                        isFinal: result.isFinal,
                        transcript: transcript.substring(0, 200)
                    });
                    const isFinal = result.isFinal || false;

                    // Skip empty transcripts but don't block the flow
                    if (transcript.length === 0) {
                        logger.debug('Empty transcript in alternative', { clientId });
                        return;
                    }

                    // Final transcripts logged at info so STT hint-tuning stays possible from
                    // Koyeb prod logs (they include finals that get dropped before translation,
                    // which the '✅ Translation completed' log does not). Interims stay at debug
                    // to avoid per-chunk spam/cost on the hot path.
                    logger[isFinal ? 'info' : 'debug']('📝 Recognition result', {
                        clientId,
                        transcript: transcript.substring(0, 200),
                        isFinal,
                        length: transcript.length,
                        sessionActive
                    });

                    // Send interim results to client for visual feedback
                    if (sessionActive) {
                        socket.emit('interim-result', {
                            text: transcript,
                            isFinal
                        });

                        // Update activity timestamp
                        updateActivity();

                        // Track text changes for pause detection
                        const previousInterimText = lastInterimText;
                        lastInterimText = transcript;
                        const textChanged = previousInterimText !== transcript;

                        // Clear pause detection timer if text is still changing
                        if (textChanged && restartStreamTimer) {
                            clearTimeout(restartStreamTimer);
                            restartStreamTimer = null;
                        }

                        // ===========================================
                        // CENTRALIZED TRANSLATION DECISION
                        // ===========================================

                        // Safety check: If rules engine not initialized, skip translation logic
                        if (!translationRules) {
                            logger.error('❌ Translation rules engine not initialized!', { clientId });
                            return;
                        }

                        // While a translation is running an interim cannot be shown. Do not ask the engine:
                        // an approval marks the words as shown, and the final would then skip them.
                        const decision = (translationInFlight && !isFinal)
                            ? { shouldTranslate: false, reason: 'translation_in_flight' }
                            : translationRules.shouldTranslate({
                                text: transcript,
                                isFinal: isFinal,
                                timeSinceLastChange: textChanged ? 0 : (Date.now() - (lastTextChangeTime || Date.now())),
                                trigger: isFinal ? 'final' : 'interim',
                                clientId: clientId
                            });

                        // Update last text change time
                        if (textChanged) {
                            lastTextChangeTime = Date.now();
                        }

                        // ===========================================
                        // ACT ON DECISION
                        // ===========================================

                        if (decision.shouldTranslate) {
                            // Skip if another translation is already in flight (prevents race conditions)
                            if (translationInFlight) {
                                logger.debug('⏳ Translation in flight, deferring', { clientId });
                                // For final results, enqueue — don't overwrite (old single-slot approach
                                // silently dropped every isFinal except the last when speaker talked fast).
                                if (isFinal) {
                                    // Cap queue at MAX_PENDING_QUEUE_DEPTH — if a network spike causes
                                    // translation to back up beyond this, drop the oldest entry (it's
                                    // already stale context) rather than accumulating a flood of out-of-sync output.
                                    if (pendingTranslationQueue.length >= MAX_PENDING_QUEUE_DEPTH) {
                                        const dropped = pendingTranslationQueue.shift();
                                        logger.warn('⚠️ Pending queue at capacity — dropping oldest entry', {
                                            clientId,
                                            dropped: dropped.transcript.substring(0, 60),
                                            queueDepth: pendingTranslationQueue.length
                                        });
                                    }
                                    pendingTranslationQueue.push({ transcript, decision });
                                    logger.info('📋 Queued pending final translation', {
                                        clientId,
                                        preview: transcript.substring(0, 60),
                                        queueDepth: pendingTranslationQueue.length
                                    });
                                }
                            } else {
                            // Acquire lock BEFORE the async gap so a second data event
                            // in the same tick cannot also pass the translationInFlight check.
                            translationInFlight = true;
                            // Clear any pending pause timer - we're translating now
                            if (restartStreamTimer) {
                                clearTimeout(restartStreamTimer);
                                restartStreamTimer = null;
                            }

                            await performTranslation(transcript, decision, true);
                            } // end of translationInFlight guard
                        } else {
                            // Translation rejected - maybe start pause detection timer
                            // Only set pause timer for interim results when max interval not reached
                            if (!isFinal && !restartStreamTimer && textChanged && translationRules) {
                                const pauseMs = translationRules.getConfig().pauseDetectionMs;

                                restartStreamTimer = setTimeout(async () => {
                                    restartStreamTimer = null;
                                    if (translationInFlight || !sessionActive) return;
                                    logger.info('⏰ PAUSE timer fired - checking rules engine', { clientId });

                                    // Re-check with rules engine after pause
                                    const pauseDecision = translationRules.shouldTranslate({
                                        text: lastInterimText,
                                        isFinal: false,
                                        timeSinceLastChange: pauseMs,
                                        trigger: 'pause',
                                        clientId: clientId
                                    });

                                    if (pauseDecision.shouldTranslate) {
                                        translationInFlight = true;
                                        await performTranslation(lastInterimText, pauseDecision, false);
                                    }
                                }, pauseMs);
                            }

                            logger.debug('⏭️ Translation skipped', {
                                clientId,
                                reason: decision.reason,
                                textPreview: transcript.substring(0, 30),
                                isFinal
                            });
                        }
                    }
                });

            // Set proactive restart timer (290s before Google's ~305s limit)
            if (streamDurationTimer) {
                clearTimeout(streamDurationTimer);
            }
            streamDurationTimer = setTimeout(() => {
                streamDurationTimer = null;
                beginPlannedRestart('duration limit');
            }, STREAM_DURATION_LIMIT_MS);
            streamStartedAt = Date.now();
            pauseDetector = new StreamPauseDetector();

            // Flush buffered audio from restart gap
            if (audioBufferDuringRestart.length > 0) {
                logger.info('📦 Flushing buffered audio from restart', {
                    clientId,
                    bufferedChunks: audioBufferDuringRestart.length
                });
                for (const audioData of audioBufferDuringRestart) {
                    if (recognizeStream && recognizeStream.writable) {
                        try {
                            const buffer = Buffer.from(audioData);
                            recognizeStream.write(buffer);
                        } catch (e) {
                            logger.warn('⚠️ Error flushing buffered audio chunk', {
                                clientId,
                                error: e.message
                            });
                        }
                    }
                }
                audioBufferDuringRestart = []; // Clear buffer
                replayedChunks = 0;
                audioBufferWarned = false;
            }

            // TOCTOU fix: clear isRestarting AFTER stream is ready and buffer is flushed.
            // Previously this was cleared before createRecognitionStream was called, leaving a
            // window where audio was neither buffered nor written to the new stream.
            isRestarting = false;
            // Reset restart counter — stream opened successfully, so this restart was not a failure.
            // Without this, 10 proactive 290s restarts over ~48 min would hit MAX_RESTART_ATTEMPTS.
            restartAttempts = 0;

            socket.emit('streaming-started', {
                sourceLanguage: currentLanguage,
                targetLanguage
            });

        } catch (error) {
            logger.error('Failed to start streaming', {
                clientId,
                error: error.message
            });
            // No stream will take the audio: stop buffering, and let the page say so.
            isRestarting = false;
            audioBufferDuringRestart = [];
            replayedChunks = 0;
            socket.emit('start-error', { message: error.message });
        }
    }

    // Socket handler for start-streaming event (validates and calls createRecognitionStream)
    socket.on('start-streaming', async ({ sourceLanguage, targetLang, translationInterval: interval, mode, isRestart }) => {
        // Input validation
        const validLanguageCodes = /^[a-z]{2}-[A-Z]{2}$/;
        const validTargetLanguages = /^[a-z]{2}(-[A-Z]{2})?$/;

        if (sourceLanguage && !validLanguageCodes.test(sourceLanguage)) {
            logger.warn('Invalid source language code', { clientId, sourceLanguage });
            socket.emit('start-error', { message: 'Invalid source language code' });
            return;
        }

        if (targetLang && !validTargetLanguages.test(targetLang)) {
            logger.warn('Invalid target language code', { clientId, targetLang });
            socket.emit('start-error', { message: 'Invalid target language code' });
            return;
        }

        let sanitizedInterval = undefined;
        if (interval !== undefined) {
            if (typeof interval === 'number' && !Number.isNaN(interval) && interval >= 1000 && interval <= 60000) {
                sanitizedInterval = interval;
            } else {
                logger.warn('Invalid translation interval provided, falling back to mode default', { clientId, interval });
            }
        }

        const validModes = ['talks', 'earbuds'];
        const selectedMode = mode && validModes.includes(mode) ? mode : 'talks';
        currentMode = selectedMode;
        voiceOn = selectedMode === 'earbuds';

        // Guard: clean up existing gRPC stream before starting a new one.
        // Without this, a duplicate start-streaming event leaks the old stream.
        if (recognizeStream) {
            logger.warn('⚠️ start-streaming while stream active - stopping existing stream', { clientId });
            cleanupStream();
        }

        // Initialize translation rules engine for this session
        translationRules = new TranslationRulesEngine(selectedMode, logger);
        audience = new Audience();
        const modeConfig = translationRules.getConfig();

        logger.info('🎯 Translation rules engine initialized', {
            clientId,
            mode: selectedMode,
            config: translationRules.getConfig()
        });

        // Call the extracted function
        await createRecognitionStream(
            sourceLanguage || 'ro-RO',
            targetLang || 'en',
            sanitizedInterval || modeConfig.translationInterval || 6000,
            selectedMode,
            isRestart || false
        );
    });

    // Receive audio data from client
    let audioChunkCount = 0;

    // Rate limiting for audio data
    let audioDataReceived = 0;
    let audioRateLimitWindow = Date.now();
    const MAX_AUDIO_BYTES_PER_SECOND = APP_CONFIG.audio?.maxBytesPerSecond || 1024 * 1024 * 2; // 2MB/sec max

    // Detect audio format once for efficiency
    let audioDataFormat = null;

    socket.on('audio-data', (audioData) => {
        // Buffer audio during restart to prevent gaps
        if ((isRestarting || isDraining) && sessionActive) {
            if ((audioData?.byteLength ?? Infinity) > MAX_AUDIO_CHUNK_SIZE) return;
            if (audioBufferDuringRestart.length < MAX_AUDIO_BUFFER_SIZE + replayedChunks) {
                audioBufferDuringRestart.push(audioData);
            } else if (!audioBufferWarned) {
                logger.warn('⚠️ Audio buffer full during restart - dropping chunks', {
                    clientId,
                    bufferSize: MAX_AUDIO_BUFFER_SIZE
                });
                audioBufferWarned = true;
            }
            // Still update activity during restart
            updateActivity();
            return;
        }

        if (recognizeStream && sessionActive && !recognizeStream.destroyed && recognizeStream.writable) {
            try {
                updateActivity(); // Reset inactivity timer on audio
                audioChunkCount++;

                // Detect format once, reuse for all subsequent chunks
                if (!audioDataFormat) {
                    if (audioData instanceof Buffer) {
                        audioDataFormat = 'buffer';
                    } else if (audioData instanceof ArrayBuffer) {
                        audioDataFormat = 'arraybuffer';
                    } else if (audioData.buffer) {
                        audioDataFormat = 'typed-array';
                    } else {
                        audioDataFormat = 'unknown';
                    }
                    logger.info(`📊 Audio format detected: ${audioDataFormat}`, { clientId });
                }

                // Fast path based on detected format
                let buffer;
                switch (audioDataFormat) {
                    case 'buffer':
                        buffer = audioData;
                        break;
                    case 'arraybuffer':
                        buffer = Buffer.from(audioData);
                        break;
                    case 'typed-array':
                        buffer = Buffer.from(audioData.buffer);
                        break;
                    default:
                        buffer = Buffer.from(audioData);
                }

                // Validate chunk size to prevent DoS attacks
                if (buffer.length > MAX_AUDIO_CHUNK_SIZE) {
                    logger.warn('Audio chunk exceeds maximum size', {
                        clientId,
                        chunkSize: buffer.length,
                        maxSize: MAX_AUDIO_CHUNK_SIZE
                    });
                    socket.emit('recognition-error', {
                        message: 'Audio chunk too large',
                        code: 'CHUNK_TOO_LARGE'
                    });
                    return;
                }

                // Rate limiting: check if client is sending too much data
                const now = Date.now();
                if (now - audioRateLimitWindow >= 1000) {
                    // Reset window every second
                    audioDataReceived = 0;
                    audioRateLimitWindow = now;
                }

                audioDataReceived += buffer.length;

                if (audioDataReceived > MAX_AUDIO_BYTES_PER_SECOND) {
                    logger.warn('Audio data rate limit exceeded', {
                        clientId,
                        bytesPerSecond: audioDataReceived,
                        maxBytes: MAX_AUDIO_BYTES_PER_SECOND
                    });
                    socket.emit('recognition-error', {
                        message: 'Audio data rate limit exceeded',
                        code: 'RATE_LIMIT_EXCEEDED'
                    });
                    return;
                }

                if (buffer.length === 0) {
                    logger.warn('Empty audio chunk received', { clientId });
                    return;
                }

                if (audioChunkCount === 1 || audioChunkCount === 5 || audioChunkCount === 10) {
                    // Log chunks with sample data for debugging
                    const samples = [];
                    for (let i = 0; i < Math.min(10, buffer.length / 2); i++) {
                        samples.push(buffer.readInt16LE(i * 2));
                    }
                    const allZeros = samples.every(s => s === 0);
                    const hasAudio = samples.some(s => Math.abs(s) > 100);
                    logger.info(`📊 Audio chunk #${audioChunkCount} received`, {
                        clientId,
                        byteLength: buffer.length,
                        firstSamples: samples,
                        allZeros,
                        hasAudio
                    });
                } else if (audioChunkCount % 50 === 0) {
                    logger.info('📊 Audio data received', {
                        clientId,
                        chunkNumber: audioChunkCount,
                        byteLength: buffer.length
                    });
                }

                const writeSuccess = recognizeStream.write(buffer);
                const inPause = pauseDetector.addChunk(buffer);
                if (inPause && Date.now() - streamStartedAt >= STREAM_DURATION_LIMIT_MS - PLANNED_RESTART_WINDOW_MS) {
                    beginPlannedRestart('pause in speech');
                }
                if (audioChunkCount === 1) {
                    logger.info('📤 First chunk written to Google Cloud', {
                        clientId,
                        writeSuccess,
                        streamWritable: recognizeStream.writable,
                        streamReadable: recognizeStream.readable
                    });
                }
            } catch (error) {
                logger.error('Error writing audio data', {
                    clientId,
                    error: error.message,
                    code: error.code,
                    stack: error.stack
                });

                // If stream is destroyed, notify client
                if (error.code === 'ERR_STREAM_DESTROYED') {
                    recognizeStream = null;
                    socket.emit('recognition-error', {
                        message: 'Stream destroyed - please restart recording',
                        code: 'STREAM_DESTROYED'
                    });
                }
            }
        } else if (recognizeStream && !recognizeStream.writable && sessionActive) {
            // Stream exists but is not writable - notify client once
            logger.warn('⚠️ Attempted to write to non-writable stream', { clientId });
            recognizeStream = null;
            socket.emit('recognition-error', {
                message: 'Stream no longer writable - please restart recording',
                code: 'STREAM_NOT_WRITABLE'
            });
        }
    });

    // Stop streaming
    socket.on('voice', (on) => {
        if (voiceOn && !on) voiceOffAt = Date.now();
        voiceOn = on === true;
    });

    socket.on('stop-streaming', () => {
        logger.info('⏹️ Stopping speech recognition stream', {
            clientId,
            translationCount,
            accumulatedLength: accumulatedText.length
        });

        sessionActive = false;

        // Clear forced translation timer
        if (restartStreamTimer) {
            clearTimeout(restartStreamTimer);
            restartStreamTimer = null;
        }

        // Clear inactivity timer
        if (inactivityTimer) {
            clearTimeout(inactivityTimer);
            inactivityTimer = null;
        }

        cleanupStream();

        socket.emit('streaming-stopped', {
            translationCount,
            accumulatedText
        });
    });

    // Disconnect
    socket.on('disconnect', (reason) => {
        billingDb.logEvent({ clientId, kind: 'client_disconnected', detail: `${reason}; translations=${translationCount}` });
        activeConnections--;
        sessionActive = false;

        // Decrement IP connection count
        const currentIpConnections = connectionsByIp.get(clientIp) || 1;
        if (currentIpConnections <= 1) {
            connectionsByIp.delete(clientIp);
        } else {
            connectionsByIp.set(clientIp, currentIpConnections - 1);
        }

        // Clear forced translation timer
        if (restartStreamTimer) {
            clearTimeout(restartStreamTimer);
            restartStreamTimer = null;
        }

        // Clear inactivity timer
        if (inactivityTimer) {
            clearTimeout(inactivityTimer);
            inactivityTimer = null;
        }

        cleanupStream();

        logger.info('❌ Client disconnected', {
            socketId: socket.id,
            clientIp,
            remainingConnections: activeConnections,
            translationCount
        });
    });
});

// ===== START SERVER =====
server.listen(PORT, async () => {
    logger.info('═══════════════════════════════════════');
    logger.info('🎉 GTranslate V4 - Google Cloud Speech');
    logger.info('═══════════════════════════════════════');
    logger.info(`🌐 Server: http://localhost:${PORT}`);
    logger.info('🎤 Speech Recognition: Google Cloud (No timeout)');
    logger.info('🌍 Translation: Google Cloud');
    logger.info(`📝 Logging: ${path.relative(__dirname, LOG_FILE)}`);
    logger.info('═══════════════════════════════════════');

    // Initialize billing database
    const dbInitialized = billingDb.initializeDatabase(logger);
    // A second (beta) service shares the database; only the main one purges and captures.
    if (dbInitialized && process.env.DISABLE_SCHEDULED_JOBS !== 'true') {
        await billingDb.createSchema(logger);

        // Purge old billing data (older than 90 days)
        await billingDb.purgeOldData(90, logger);

        // Schedule daily purge at 2 AM
        const scheduleDailyPurge = () => {
            const now = new Date();
            const next2AM = new Date(
                now.getFullYear(),
                now.getMonth(),
                now.getDate() + 1,
                2, 0, 0
            );
            const timeUntil2AM = next2AM.getTime() - now.getTime();

            setTimeout(async () => {
                await billingDb.purgeOldData(90, logger);
                await billingDb.purgeOldArchive();
                // Schedule next purge
                setInterval(() => {
                    billingDb.purgeOldData(90, logger);
                    billingDb.purgeOldArchive();
                }, 24 * 60 * 60 * 1000); // Every 24 hours
            }, timeUntil2AM);
        };

        scheduleDailyPurge();
        logger.info('🗑️ Scheduled daily purge of billing data older than 90 days');

        // Schedule meeting log captures (Europe/Bucharest = EET/EEST)
        // Sun 13:50, Sun 14:40 — normal Sunday meeting times
        // Thu 19:50, Thu 20:45
        const meetingSchedules = [
            { cron: '50 13 * * 0', label: 'sun-1350' },
            { cron: '40 14 * * 0', label: 'sun-1440' },
            { cron: '50 19 * * 4', label: 'thu-1950' },
            { cron: '45 20 * * 4', label: 'thu-2045' },
        ];
        for (const { cron: schedule, label } of meetingSchedules) {
            if (!cron.validate(schedule)) {
                throw new Error(`Invalid cron expression for label="${label}": "${schedule}"`);
            }
            cron.schedule(schedule, async () => {
                try {
                    logger.info(`[snapshot] Auto-capturing meeting log: ${label}`);
                    const count = await billingDb.captureSnapshot(label);
                    logger.info(`[snapshot] Saved ${count} rows, label="${label}"`);
                } catch (err) {
                    logger.error(`[snapshot] Failed for label="${label}": ${err.message}`, { stack: err.stack });
                }
            }, { timezone: 'Europe/Bucharest' });
        }
        logger.info(`[scheduler] Registered ${meetingSchedules.length} cron jobs for meeting log capture (Europe/Bucharest)`);

        // Safety net: mirror translation_log into translation_log_archive every 5 minutes, but
        // only inside meeting windows (regular Thu/Sun plus one-off windows in
        // capture-windows.json - see capture-windows.js). Fixes 2026-09-26: an off-schedule
        // Saturday meeting had no automatic capture. It must NOT query around the clock: a
        // Neon query every 5 min defeats its 5-min auto-suspend, and the always-awake
        // compute used the whole monthly CPU quota (Oct 2026). Outside a window the tick
        // does no DB work at all. Tick every 5 min because translation_log purges by BOTH a
        // 45-min age cutoff AND a 499-row cap, so a slower poll could lose rows in a burst.
        const ARCHIVE_CRON = '*/5 * * * *';
        if (!cron.validate(ARCHIVE_CRON)) {
            throw new Error(`Invalid cron expression for translation_log_archive job: "${ARCHIVE_CRON}"`);
        }
        cron.schedule(ARCHIVE_CRON, async () => {
            if (!isInCaptureWindow(new Date(), loadExtraWindows(undefined, logger))) return;
            try {
                const count = await billingDb.archiveTranslationLog();
                archiveStatus.lastRunAt = new Date().toISOString();
                archiveStatus.lastError = null;
                if (count > 0) {
                    logger.info(`[archive] Archived ${count} new translation_log rows`);
                }
            } catch (err) {
                archiveStatus.lastRunAt = new Date().toISOString();
                archiveStatus.lastError = err.message;
                logger.error(`[archive] Failed: ${err.message}`, { stack: err.stack });
            }
        });
        logger.info('[scheduler] Registered translation_log_archive safety-net job (every 5 min, meeting windows only)');
    }

    logger.info('✅ Ready to receive connections');
});

// ===== GRACEFUL SHUTDOWN =====
let shuttingDown = false;
async function gracefulShutdown(signal) {
    if (shuttingDown) return; // ignore repeated signals
    shuttingDown = true;
    logger.info(`Shutting down gracefully (${signal})...`);

    // Hard deadline: if server.close() never fires its callback (e.g. a hung
    // Socket.IO connection keeps the server open), exit anyway so the platform
    // doesn't have to SIGKILL us after its grace window.
    const forceExit = setTimeout(() => {
        logger.warn('Graceful shutdown timed out — forcing exit');
        process.exit(0);
    }, 10000);
    forceExit.unref();

    try {
        await billingDb.closeDatabase(logger);
    } catch (err) {
        logger.error('Error closing database during shutdown', { error: err.message });
    }

    // Notify then cleanly disconnect Socket.IO clients before closing. http.Server.close()
    // alone does NOT terminate Socket.IO's long-lived transports, so mid-meeting a
    // deploy-time SIGTERM would leave sockets open, server.close()'s callback would never
    // fire, and the 10s force-exit would hard-kill every session with no warning. io.close()
    // disconnects all clients (they auto-reconnect) and closes the underlying HTTP server.
    try {
        io.emit('server-shutdown', { message: 'Translation service restarting — reconnecting shortly…' });
    } catch (err) { /* best-effort notice */ }
    io.close(() => {
        logger.info('Server closed');
        clearTimeout(forceExit);
        process.exit(0);
    });
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Safety net: log unhandled rejections without crashing.
process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection (non-fatal):', {
        reason: reason instanceof Error ? reason.message : String(reason),
        stack: reason instanceof Error ? reason.stack : undefined
    });
});

// Safety net: log uncaught exceptions without crashing the process.
// Deliberate availability-over-strict-correctness tradeoff for LIVE meetings:
// a deferred stream error (see the v190 Duplexify fix) or similar late throw
// should not take the whole translation service down mid-meeting. Node's default
// would exit; we log and keep serving. Truly fatal conditions (OOM) still exit
// on their own and Koyeb restarts the instance.
// Escalation valve: if exceptions recur rapidly (a systemic bug rather than a
// one-off late throw), stop absorbing them and exit so Koyeb restarts clean
// instead of the process degrading silently for the rest of the meeting.
let _uncaughtCount = 0;
let _uncaughtWindowStart = Date.now();
process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception (non-fatal — kept alive for live meeting):', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined
    });
    const now = Date.now();
    if (now - _uncaughtWindowStart > 60000) { _uncaughtCount = 0; _uncaughtWindowStart = now; }
    if (++_uncaughtCount >= 10) {
        logger.error('Too many uncaught exceptions in 60s — exiting for a clean restart');
        process.exit(1);
    }
});
