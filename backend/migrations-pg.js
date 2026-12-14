const logger = require('./logger');

async function runMigrations() {
    logger.info('No account-related database migrations are configured.');
}

if (require.main === module) {
    runMigrations()
        .then(() => process.exit(0))
        .catch((error) => {
            logger.error('Migration check failed:', error);
            process.exit(1);
        });
}

module.exports = { runMigrations };
