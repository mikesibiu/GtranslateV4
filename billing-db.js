/**
 * Billing Database Module
 * Handles persistent storage of usage tracking data in PostgreSQL
 * Automatically purges data older than 90 days
 */

const { Pool } = require('pg');

// PostgreSQL connection pool
let pool = null;

/**
 * Initialize database connection
 * Uses DATABASE_URL environment variable (set as a Koyeb env var; Neon connection string)
 */
function initializeDatabase(logger) {
    const connectionString = process.env.DATABASE_URL;

    if (!connectionString) {
        logger.warn('⚠️ DATABASE_URL not found - billing data will not be persisted');
        logger.warn('   Set DATABASE_URL to a Neon connection string in Koyeb environment variables.');
        return false;
    }

    try {
        pool = new Pool({
            connectionString,
            ssl: { rejectUnauthorized: false },
            max: 10, // Maximum connections in pool
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 10000,
        });

        // Without this handler, pg emits an uncaught 'error' event on idle connections
        // (e.g. network blips to Neon) which crashes the Node.js process.
        pool.on('error', (err) => {
            logger.error('Billing pool idle client error (non-fatal):', { error: err.message });
        });

        logger.info('✅ PostgreSQL connection pool initialized');
        return true;
    } catch (error) {
        logger.error('❌ Failed to initialize PostgreSQL pool:', error.message);
        return false;
    }
}

/**
 * Create database schema if it doesn't exist
 */
async function createSchema(logger) {
    if (!pool) {
        logger.warn('Database not initialized - skipping schema creation');
        return false;
    }

    const createTableSQL = `
        CREATE TABLE IF NOT EXISTS billing_usage (
            id SERIAL PRIMARY KEY,
            timestamp TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            session_date DATE NOT NULL,
            source_language VARCHAR(10) NOT NULL,
            usage_type VARCHAR(20) NOT NULL CHECK (usage_type IN ('stt', 'translation', 'glossary')),
            amount NUMERIC(12, 4) NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_billing_session_date ON billing_usage(session_date);
        CREATE INDEX IF NOT EXISTS idx_billing_source_language ON billing_usage(source_language);
        CREATE INDEX IF NOT EXISTS idx_billing_created_at ON billing_usage(created_at);

        CREATE TABLE IF NOT EXISTS translation_log (
            id SERIAL PRIMARY KEY,
            session_id VARCHAR(64) NOT NULL,
            client_id VARCHAR(64) NOT NULL,
            source_text TEXT NOT NULL,
            translated_text TEXT NOT NULL,
            source_language VARCHAR(10),
            target_language VARCHAR(10),
            translation_reason VARCHAR(40),
            app_version VARCHAR(20),
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_tlog_session ON translation_log(session_id);
        CREATE INDEX IF NOT EXISTS idx_tlog_created_at ON translation_log(created_at);

        CREATE TABLE IF NOT EXISTS meeting_snapshots (
            id SERIAL PRIMARY KEY,
            snapshot_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            snapshot_label VARCHAR(64) NOT NULL,
            session_id VARCHAR(64),
            source_text TEXT NOT NULL,
            translated_text TEXT NOT NULL,
            translation_reason VARCHAR(40),
            source_language VARCHAR(10),
            original_created_at TIMESTAMP WITH TIME ZONE
        );

        CREATE INDEX IF NOT EXISTS idx_snap_snapshot_at ON meeting_snapshots(snapshot_at);
        CREATE INDEX IF NOT EXISTS idx_snap_label ON meeting_snapshots(snapshot_label);

        -- Mirrors translation_log continuously (see archiveTranslationLog()) so that ANY
        -- meeting is durably captured, not just the 4 scheduled Thu/Sun slots. translation_log
        -- itself purges rows older than 45 minutes; this table never purges rows on its own.
        CREATE TABLE IF NOT EXISTS translation_log_archive (LIKE translation_log INCLUDING ALL);

        -- Things that happen during a meeting but never become a translation row (speech dropped
        -- as "already shown", phone disconnects, recognition errors). Read by the automatic
        -- after-meeting review, which cannot see the server logs. Small: a few dozen rows/meeting.
        CREATE TABLE IF NOT EXISTS meeting_events (
            id SERIAL PRIMARY KEY,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            client_id VARCHAR(64),
            kind VARCHAR(40) NOT NULL,
            detail TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_mevents_created_at ON meeting_events(created_at);
    `;

    try {
        await pool.query(createTableSQL);
        logger.info('✅ Billing database schema created/verified');
        return true;
    } catch (error) {
        logger.error('❌ Failed to create database schema:', error.message);
        return false;
    }
}

/**
 * Track usage (STT, translation, or glossary)
 * @param {string} usageType - 'stt', 'translation', or 'glossary'
 * @param {number} amount - Minutes (for STT) or characters (for translation/glossary)
 * @param {string} sourceLanguage - Language code (e.g., 'ro-RO', 'en-US')
 */
async function trackUsage(usageType, amount, sourceLanguage) {
    if (!pool) {
        return false; // Database not available
    }

    const query = `
        INSERT INTO billing_usage (session_date, source_language, usage_type, amount)
        VALUES (CURRENT_DATE, $1, $2, $3)
    `;

    try {
        await pool.query(query, [sourceLanguage, usageType, amount]);
        return true;
    } catch (error) {
        console.error('Failed to track usage:', error.message);
        return false;
    }
}

/**
 * Get usage summary for a date range
 * @param {Date} startDate - Start date (inclusive)
 * @param {Date} endDate - End date (inclusive)
 * @returns {Promise<Object>} Usage summary with totals and per-language breakdown
 */
async function getUsageSummary(startDate, endDate) {
    if (!pool) {
        return {
            totals: { sttMinutes: 0, translationChars: 0, glossaryChars: 0 },
            languages: {}
        };
    }

    const query = `
        SELECT
            source_language,
            usage_type,
            SUM(amount) as total_amount
        FROM billing_usage
        WHERE session_date >= $1 AND session_date <= $2
        GROUP BY source_language, usage_type
        ORDER BY source_language, usage_type
    `;

    try {
        const result = await pool.query(query, [startDate, endDate]);

        const summary = {
            totals: {
                sttMinutes: 0,
                translationChars: 0,
                glossaryChars: 0
            },
            languages: {}
        };

        result.rows.forEach(row => {
            const lang = row.source_language;
            const type = row.usage_type;
            const amount = parseFloat(row.total_amount);

            // Initialize language entry if needed
            if (!summary.languages[lang]) {
                summary.languages[lang] = {
                    sttMinutes: 0,
                    translationChars: 0,
                    glossaryChars: 0
                };
            }

            // Update language-specific totals
            if (type === 'stt') {
                summary.languages[lang].sttMinutes += amount;
                summary.totals.sttMinutes += amount;
            } else if (type === 'translation') {
                summary.languages[lang].translationChars += amount;
                summary.totals.translationChars += amount;
            } else if (type === 'glossary') {
                summary.languages[lang].glossaryChars += amount;
                summary.totals.glossaryChars += amount;
            }
        });

        return summary;
    } catch (error) {
        console.error('Failed to get usage summary:', error.message);
        return {
            totals: { sttMinutes: 0, translationChars: 0, glossaryChars: 0 },
            languages: {}
        };
    }
}

/**
 * Get daily usage for the last N days
 * @param {number} days - Number of days to retrieve
 * @returns {Promise<Array>} Array of daily usage totals
 */
async function getDailyUsage(days = 30) {
    if (!pool) {
        return [];
    }

    const query = `
        SELECT
            session_date,
            usage_type,
            SUM(amount) as total_amount
        FROM billing_usage
        WHERE session_date >= CURRENT_DATE - ($1 * INTERVAL '1 day')
        GROUP BY session_date, usage_type
        ORDER BY session_date DESC, usage_type
    `;

    try {
        const result = await pool.query(query, [days]);

        // Group by date
        const dailyUsage = {};
        result.rows.forEach(row => {
            const date = row.session_date.toISOString().split('T')[0];
            if (!dailyUsage[date]) {
                dailyUsage[date] = {
                    date,
                    sttMinutes: 0,
                    translationChars: 0,
                    glossaryChars: 0
                };
            }

            const amount = parseFloat(row.total_amount);
            if (row.usage_type === 'stt') {
                dailyUsage[date].sttMinutes += amount;
            } else if (row.usage_type === 'translation') {
                dailyUsage[date].translationChars += amount;
            } else if (row.usage_type === 'glossary') {
                dailyUsage[date].glossaryChars += amount;
            }
        });

        return Object.values(dailyUsage);
    } catch (error) {
        console.error('Failed to get daily usage:', error.message);
        return [];
    }
}

/**
 * Purge billing data older than specified days
 * @param {number} days - Delete data older than this many days (default: 90)
 */
async function purgeOldData(days = 90, logger) {
    if (!pool) {
        return 0;
    }

    const query = `
        DELETE FROM billing_usage
        WHERE created_at < CURRENT_TIMESTAMP - ($1 * INTERVAL '1 day')
    `;

    try {
        const result = await pool.query(query, [days]);
        const deletedCount = result.rowCount;

        if (deletedCount > 0) {
            logger.info(`🗑️ Purged ${deletedCount} billing records older than ${days} days`);
        }

        return deletedCount;
    } catch (error) {
        logger.error('Failed to purge old data:', error.message);
        return 0;
    }
}

/**
 * Log a translation event for debugging and quality review.
 * Performs lazy cleanup: deletes entries older than 45 minutes before inserting,
 * and caps the table at 500 rows to stay within free-tier limits.
 *
 * @param {Object} entry - Translation event data
 * @param {string} entry.sessionId  - Unique session identifier
 * @param {string} entry.clientId   - Socket client ID
 * @param {string} entry.sourceText - Original (STT) text
 * @param {string} entry.translatedText - Translated output
 * @param {string} entry.sourceLanguage - e.g. 'ro-RO'
 * @param {string} entry.targetLanguage - e.g. 'en'
 * @param {string} entry.reason     - Decision reason ('sentence_ending', 'max_interval', …)
 * @param {string} entry.appVersion - e.g. 'v160'
 */
async function logTranslation(entry) {
    if (!pool) return false;

    try {
        // Lazy cleanup: remove entries older than 45 minutes for this session
        await pool.query(
            `DELETE FROM translation_log WHERE created_at < NOW() - INTERVAL '45 minutes'`
        );

        // Hard cap: keep only the newest 499 rows across all sessions (free-tier safety)
        await pool.query(`
            DELETE FROM translation_log WHERE id NOT IN (
                SELECT id FROM translation_log ORDER BY created_at DESC LIMIT 499
            )
        `);

        await pool.query(
            `INSERT INTO translation_log
                (session_id, client_id, source_text, translated_text,
                 source_language, target_language, translation_reason, app_version)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
                entry.sessionId || '',
                entry.clientId || '',
                (entry.sourceText || '').substring(0, 1000),
                (entry.translatedText || '').substring(0, 1000),
                entry.sourceLanguage || '',
                entry.targetLanguage || '',
                entry.reason || '',
                entry.appVersion || ''
            ]
        );
        return true;
    } catch (error) {
        // Non-fatal — don't let logging errors break translation flow
        console.error('Failed to log translation:', error.message);
        return false;
    }
}

/**
 * Capture a snapshot of the current translation_log into meeting_snapshots.
 * Called by POST /internal/capture-logs at scheduled meeting times.
 *
 * @param {string} label - Human-readable label e.g. 'sun-1350', 'thu-2045'
 * @returns {Promise<number>} Number of rows inserted
 */
async function captureSnapshot(label) {
    if (!pool) return 0;

    // Purge snapshots older than 365 days (keep one year of meeting history)
    await pool.query(
        `DELETE FROM meeting_snapshots WHERE snapshot_at < NOW() - INTERVAL '365 days'`
    );

    const result = await pool.query(
        `INSERT INTO meeting_snapshots
            (snapshot_label, session_id, source_text, translated_text,
             translation_reason, source_language, original_created_at)
         SELECT $1, session_id, source_text, translated_text,
                translation_reason, source_language, created_at
         FROM translation_log
         ORDER BY created_at ASC`,
        [label]
    );
    return result.rowCount;
}

/**
 * Mirror translation_log into translation_log_archive, which never purges rows on
 * its own. Run this on a fixed interval (e.g. every 5 min, every day) so ANY
 * meeting is durably captured — not just the 4 scheduled Thu/Sun snapshot times.
 *
 * Idempotent: relies on translation_log's own primary key ("id") to skip rows
 * already archived, so calling this on a schedule when there's no live meeting
 * (translation_log empty or unchanged) is a cheap no-op, not a growing duplicate.
 *
 * Column list is explicit (not `SELECT *` into a bare `INSERT`) so that a future
 * `ALTER TABLE translation_log ADD COLUMN ...` fails loudly here instead of either
 * silently miscopying columns or throwing on every single cron tick. If you add a
 * column to translation_log, add it to translation_log_archive too (ALTER TABLE
 * translation_log_archive ADD COLUMN IF NOT EXISTS ...) and to both lists below.
 *
 * @returns {Promise<number>} Number of new rows archived this run
 */
async function archiveTranslationLog() {
    if (!pool) return 0;

    const result = await pool.query(
        `INSERT INTO translation_log_archive
            (id, session_id, client_id, source_text, translated_text,
             source_language, target_language, translation_reason, app_version, created_at)
         SELECT id, session_id, client_id, source_text, translated_text,
                source_language, target_language, translation_reason, app_version, created_at
         FROM translation_log
         ON CONFLICT (id) DO NOTHING`
    );
    return result.rowCount;
}

/**
 * Purge translation_log_archive rows older than 365 days. Called from the daily
 * purge scheduler (not from archiveTranslationLog itself, which runs every 5 min
 * during meeting windows and doesn't need this check nearly that often).
 */
async function purgeOldArchive() {
    if (!pool) return 0;
    const result = await pool.query(
        `DELETE FROM translation_log_archive WHERE created_at < NOW() - INTERVAL '365 days'`
    );
    return result.rowCount;
}

const EVENT_KINDS = new Set(['client_connected', 'client_disconnected', 'speech_skipped', 'stt_error', 'voice_echo']);

/**
 * Record a meeting event (see meeting_events). Fire-and-forget: never throws, never blocks
 * translation. Unknown kinds are ignored; detail is capped at 1000 chars.
 * @param {{clientId?: string, kind: string, detail?: string}} entry
 */
const _eventTimes = [];
async function logEvent(entry) {
    if (!pool || !entry || !EVENT_KINDS.has(entry.kind)) return false;
    // Cap: a phone stuck in a reconnect loop must not flood the shared pool (100 events/minute).
    // speech_skipped is exempt (at most one per translation) so a storm cannot hide dropped speech.
    if (entry.kind !== 'speech_skipped') {
        const cutoff = Date.now() - 60000;
        while (_eventTimes.length && _eventTimes[0] < cutoff) _eventTimes.shift();
        if (_eventTimes.length >= 100) return false;
        _eventTimes.push(Date.now());
    }
    try {
        // Purge old events here too (on connects only, so rarely), in case no review reads them.
        if (entry.kind === 'client_connected') {
            await pool.query(`DELETE FROM meeting_events WHERE created_at < NOW() - INTERVAL '120 days'`);
        }
        await pool.query(
            'INSERT INTO meeting_events (client_id, kind, detail) VALUES ($1, $2, $3)',
            [String(entry.clientId || '').substring(0, 64), entry.kind, String(entry.detail || '').substring(0, 1000)]
        );
        return true;
    } catch {
        return false;
    }
}

/**
 * Meeting events for one Europe/Bucharest calendar day, oldest first (same day bounds as
 * getMeetingRows). Also purges events older than 120 days.
 * @param {string} localDate - 'YYYY-MM-DD' (validated by the caller)
 */
async function getMeetingEvents(localDate, limit = 2000) {
    if (!pool) return [];
    await pool.query(`DELETE FROM meeting_events WHERE created_at < NOW() - INTERVAL '120 days'`);
    const result = await pool.query(
        `SELECT to_char(created_at AT TIME ZONE 'Europe/Bucharest', 'HH24:MI:SS') AS local_time,
                client_id, kind, detail
         FROM meeting_events
         WHERE created_at >= ($1::date)::timestamp AT TIME ZONE 'Europe/Bucharest'
           AND created_at <  ($1::date + 1)::timestamp AT TIME ZONE 'Europe/Bucharest'
         ORDER BY created_at ASC
         LIMIT $2`,
        [localDate, limit]
    );
    return result.rows;
}

/**
 * All archived translation rows for one Europe/Bucharest calendar day, oldest first.
 * Read-only; used by the automatic after-meeting review (GET /internal/meeting-rows).
 * @param {string} localDate - 'YYYY-MM-DD' (validated by the caller)
 * @param {number} [limit=5000] - hard cap on rows returned
 * @returns {Promise<Array<object>>}
 */
async function getMeetingRows(localDate, limit = 5000) {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT to_char(created_at AT TIME ZONE 'Europe/Bucharest', 'HH24:MI:SS') AS local_time,
                client_id, translation_reason, source_text, translated_text,
                source_language, target_language, app_version
         FROM translation_log_archive
         WHERE created_at >= ($1::date)::timestamp AT TIME ZONE 'Europe/Bucharest'
           AND created_at <  ($1::date + 1)::timestamp AT TIME ZONE 'Europe/Bucharest'
         ORDER BY created_at ASC
         LIMIT $2`,
        [localDate, limit]
    );
    return result.rows;
}

/**
 * Close database connection (for graceful shutdown)
 */
async function closeDatabase(logger) {
    if (pool) {
        await pool.end();
        logger.info('PostgreSQL connection pool closed');
    }
}

module.exports = {
    initializeDatabase,
    createSchema,
    trackUsage,
    getUsageSummary,
    getDailyUsage,
    purgeOldData,
    logTranslation,
    archiveTranslationLog,
    purgeOldArchive,
    captureSnapshot,
    getMeetingRows,
    getMeetingEvents,
    logEvent,
    closeDatabase
};
