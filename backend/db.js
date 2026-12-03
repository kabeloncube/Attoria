const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env'), quiet: true });

const originalEmitWarning = process.emitWarning.bind(process);
process.emitWarning = function (warning, ...args) {
    const message = typeof warning === 'string' ? warning : (warning && warning.message ? warning.message : '');
    if (message.includes('SECURITY WARNING: The SSL modes')) {
        return;
    }
    return originalEmitWarning(warning, ...args);
};

const sqlite3 = require('sqlite3').verbose();
const { Pool } = require('pg');
const logger = require('./logger');

const sqliteDbPath = path.resolve(__dirname, '..', 'users.db');
let sqliteDb;
function getSqliteDb() {
    if (!sqliteDb) sqliteDb = new sqlite3.Database(sqliteDbPath);
    return sqliteDb;
}

const sqliteCompat = {
    serialize(fn) {
        return getSqliteDb().serialize(fn);
    },
    query(sql, params) {
        return new Promise((resolve, reject) => {
            getSqliteDb().all(sql, Array.isArray(params) ? params : params == null ? [] : [params], (err, rows) => {
                if (err) return reject(err);
                resolve({ rows });
            });
        });
    },
    run(sql, params, callback) {
        const finalCallback = typeof params === 'function' ? params : callback;
        const finalParams = typeof params === 'function' ? [] : (Array.isArray(params) ? params : params == null ? [] : [params]);

        return getSqliteDb().run(sql, finalParams, function onRun(err) {
            if (typeof finalCallback === 'function') {
                finalCallback.call(this, err);
            }
        });
    },
    get(sql, params, callback) {
        const finalCallback = typeof params === 'function' ? params : callback;
        const finalParams = typeof params === 'function' ? [] : (Array.isArray(params) ? params : params == null ? [] : [params]);

        return getSqliteDb().get(sql, finalParams, (err, row) => {
            if (typeof finalCallback === 'function') {
                finalCallback(err, row);
            }
        });
    },
    all(sql, params, callback) {
        const finalCallback = typeof params === 'function' ? params : callback;
        const finalParams = typeof params === 'function' ? [] : (Array.isArray(params) ? params : params == null ? [] : [params]);

        return getSqliteDb().all(sql, finalParams, (err, rows) => {
            if (typeof finalCallback === 'function') {
                finalCallback(err, rows || []);
            }
        });
    },
    close() {
        return sqliteDb ? new Promise((resolve, reject) => sqliteDb.close(error => error ? reject(error) : resolve())) : Promise.resolve();
    },
    end() {
        return sqliteCompat.close();
    },
    connect() {
        return {
            query(sql, params) {
                return new Promise((resolve, reject) => {
                    getSqliteDb().all(sql, Array.isArray(params) ? params : params == null ? [] : [params], (err, rows) => {
                        if (err) return reject(err);
                        resolve({ rows });
                    });
                });
            },
            release() {},
        };
    },
};

function createPgDatabase() {
    const connectionString = process.env.DATABASE_URL ||
        `postgresql://${process.env.DB_USER || 'attoria'}:${process.env.DB_PASSWORD || ''}@${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || 5432}/${process.env.DB_NAME || 'attoria_db'}`;

    const pool = new Pool({
        connectionString,
        ssl: process.env.DB_SSL === 'true' || connectionString.includes('sslmode=require')
            ? { rejectUnauthorized: true }
            : false,
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 15000,
    });

    function normalizeSqliteToPostgres(sql) {
        let normalized = sql;
        normalized = normalized.replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, 'SERIAL PRIMARY KEY');
        normalized = normalized.replace(/BOOLEAN\s+DEFAULT\s+1/gi, 'BOOLEAN DEFAULT TRUE');
        normalized = normalized.replace(/BOOLEAN\s+DEFAULT\s+0/gi, 'BOOLEAN DEFAULT FALSE');
        normalized = normalized.replace(/DATETIME\b/gi, 'TIMESTAMP');
        return normalized;
    }

    function replaceQuestionMarks(sql, params) {
        let nextIndex = 1;
        const normalizedParams = Array.isArray(params) ? params : params == null ? [] : [params];
        const valueSql = sql.replace(/\?/g, () => `$${nextIndex++}`);
        return { sql: valueSql, params: normalizedParams };
    }

    function buildStatement(sql, params) {
        const normalizedSql = normalizeSqliteToPostgres(sql);
        return replaceQuestionMarks(normalizedSql, params);
    }

    const pgDb = {
        serialize(fn) {
            if (typeof fn === 'function') fn();
        },
        query(sql, params) {
            const { sql: preparedSql, params: preparedParams } = buildStatement(sql, params);
            return pool.query(preparedSql, preparedParams);
        },
        run(sql, params, callback) {
            const finalCallback = typeof params === 'function' ? params : callback;
            const parsedParams = typeof params === 'function' ? [] : params;
            const { sql: preparedSql, params: preparedParams } = buildStatement(sql, parsedParams);
            const isInsert = /^\s*INSERT\b/i.test(preparedSql);
            const finalSql = isInsert && !/RETURNING\b/i.test(preparedSql) ? `${preparedSql} RETURNING id` : preparedSql;

            return pool.query(finalSql, preparedParams)
                .then((result) => {
                    const context = {
                        changes: result && typeof result.rowCount === 'number' ? result.rowCount : 0,
                        lastID: result && Array.isArray(result.rows) && result.rows[0] && result.rows[0].id ? result.rows[0].id : null,
                    };
                    if (typeof finalCallback === 'function') {
                        finalCallback.call(context, null);
                    }
                    return context;
                })
                .catch((error) => {
                    if (typeof finalCallback === 'function') {
                        finalCallback.call({ changes: 0, lastID: null }, error);
                        return null;
                    }
                    throw error;
                });
        },
        get(sql, params, callback) {
            const finalCallback = typeof params === 'function' ? params : callback;
            const parsedParams = typeof params === 'function' ? [] : params;
            const { sql: preparedSql, params: preparedParams } = buildStatement(sql, parsedParams);

            return pool.query(preparedSql, preparedParams)
                .then((result) => {
                    const row = result && result.rows && result.rows[0] ? result.rows[0] : null;
                    if (typeof finalCallback === 'function') {
                        finalCallback(null, row);
                    }
                    return row;
                })
                .catch((error) => {
                    if (typeof finalCallback === 'function') {
                        finalCallback(error, null);
                        return null;
                    }
                    throw error;
                });
        },
        all(sql, params, callback) {
            const finalCallback = typeof params === 'function' ? params : callback;
            const parsedParams = typeof params === 'function' ? [] : params;
            const { sql: preparedSql, params: preparedParams } = buildStatement(sql, parsedParams);

            return pool.query(preparedSql, preparedParams)
                .then((result) => {
                    const rows = result && Array.isArray(result.rows) ? result.rows : [];
                    if (typeof finalCallback === 'function') {
                        finalCallback(null, rows);
                    }
                    return rows;
                })
                .catch((error) => {
                    if (typeof finalCallback === 'function') {
                        finalCallback(error, []);
                        return [];
                    }
                    throw error;
                });
        },
        close() {
            return pool.end();
        },
        end() {
            return pool.end();
        },
        connect() {
            return pool.connect();
        },
    };

    pool.on('error', (err) => {
        logger.error('Unexpected error on idle PostgreSQL client', err);
    });

    return pgDb;
}

const pgDb = createPgDatabase();
const state = { usePg: false };
const postgresConfigured = Boolean(process.env.DATABASE_URL);
let postgresConnectionError = null;
let serializationContext = null;

function describeConnectionError(error) {
    if (!error) return 'unknown connection error';
    const details = [];
    if (error.code) details.push(`code ${error.code}`);
    if (typeof error.message === 'string' && error.message.trim()) details.push(error.message.trim());
    if (Array.isArray(error.errors)) {
        for (const nested of error.errors) {
            const nestedDetails = [nested.code, nested.message].filter(value => typeof value === 'string' && value.trim());
            if (nestedDetails.length) details.push(nestedDetails.join(': '));
        }
    }
    if (!details.length && typeof error.stack === 'string') details.push(error.stack.split('\n')[0]);
    return details.join('; ') || 'unknown connection error';
}

const databaseReady = postgresConfigured
    ? pgDb.query('SELECT 1 AS ok')
        .then(() => {
            state.usePg = true;
            logger.info('Using Neon/Postgres database for application queries.');
        })
        .catch((error) => {
            postgresConnectionError = error;
            logger.error('Configured Neon/Postgres database is unavailable; database queries will fail instead of falling back to users.db. %s', describeConnectionError(error));
        })
    : Promise.resolve();

function activeDatabase() {
    if (!postgresConfigured) return Promise.resolve(sqliteCompat);
    return databaseReady.then(() => {
        if (!state.usePg) {
            throw new Error(`Neon/Postgres is configured but unavailable: ${postgresConnectionError?.message || 'connection check failed'}`);
        }
        return pgDb;
    });
}

function callbackFor(method, args) {
    if (method === 'run') return typeof args[1] === 'function' ? args[1] : args[2];
    return typeof args[1] === 'function' ? args[1] : args[2];
}

function dispatch(method, args) {
    const execute = () => activeDatabase()
        .then(database => database[method](...args));
    const context = serializationContext;
    const operation = context ? context.tail.then(execute) : execute();
    if (context) context.tail = operation.catch(() => {});

    return operation
        .catch(error => {
            const callback = callbackFor(method, args);
            if (typeof callback !== 'function') throw error;
            const thisArg = method === 'run' ? { changes: 0, lastID: null } : null;
            callback.call(thisArg, error, method === 'all' ? [] : null);
            return null;
        });
}

const db = {
    serialize(fn) {
        if (!postgresConfigured) return sqliteCompat.serialize(fn);
        if (typeof fn !== 'function') return undefined;

        const previousContext = serializationContext;
        serializationContext = previousContext || { tail: Promise.resolve() };
        try {
            return fn();
        } finally {
            serializationContext = previousContext;
        }
    },
    query(sql, params) {
        return dispatch('query', [sql, params]);
    },
    run(sql, params, callback) {
        return dispatch('run', [sql, params, callback]);
    },
    get(sql, params, callback) {
        return dispatch('get', [sql, params, callback]);
    },
    all(sql, params, callback) {
        return dispatch('all', [sql, params, callback]);
    },
    close() {
        return Promise.all([sqliteCompat.close(), pgDb.close()])
            .catch(() => {});
    },
    connect() {
        if (!postgresConfigured) return sqliteCompat.connect();
        return activeDatabase().then(database => database.connect());
    },
    end() {
        return db.close();
    },
};

module.exports = db;
