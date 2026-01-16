/**
 * Interview Bot - Main Entry Point
 * 
 * Orchestrates the interview automation:
 * 1. Launches headless browser via Puppeteer
 * 2. Sets up virtual audio capture/playback
 * 3. Connects to LLM for real-time conversation
 */

const { launchBrowser, closeBrowser } = require('./browser/puppeteer-launcher');
const { navigateToInterview, injectAutomation, setupAudioDevices } = require('./browser/page-controller');
const { createLLMClient } = require('./llm/client');
const { createConversation } = require('./llm/conversation');
const ConversationLogger = require('./utils/conversation-logger');
const { createSafeMetrics } = require('./metrics');

// Environment variables
const INTERVIEW_URL = process.env.INTERVIEW_URL;
const INTERVIEW_PASSWORD = process.env.INTERVIEW_PASSWORD || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const TIMEOUT_SECONDS = parseInt(process.env.TIMEOUT_SECONDS || '1800', 10);
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';

// Logger utility
const logger = {
  debug: (...args) => LOG_LEVEL === 'debug' && console.log('[DEBUG]', ...args),
  info: (...args) => console.log('[INFO]', ...args),
  warn: (...args) => console.warn('[WARN]', ...args),
  error: (...args) => console.error('[ERROR]', ...args),
};

// Health check server
const http = require('http');
let isHealthy = false;

const healthServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(isHealthy ? 200 : 503);
    res.end(JSON.stringify({ 
      status: isHealthy ? 'ok' : 'starting',
      timestamp: new Date().toISOString()
    }));
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

healthServer.listen(3000, () => {
  logger.info('Health check server listening on port 3000');
});

// Global state for cleanup access from signal handlers
let globalState = {
  browser: null,
  page: null,
  llmClient: null,
  conversationLogger: null,
  metricsCollector: null,
  timeoutId: null,
  isCleaningUp: false
};

// Cleanup function (accessible globally for signal handlers)
async function cleanup(reason = 'unknown') {
  if (globalState.isCleaningUp) {
    logger.debug('Cleanup already in progress, skipping');
    return;
  }
  globalState.isCleaningUp = true;

  logger.info('Cleaning up...');
  isHealthy = false;

  if (globalState.timeoutId) {
    clearTimeout(globalState.timeoutId);
  }

  // Save metrics report before cleanup
  if (globalState.metricsCollector) {
    try {
      globalState.metricsCollector.onSessionEnd(reason);
      logger.info('Generating interview metrics report...');
      const { filePath } = await globalState.metricsCollector.saveReport('./reports');
      logger.info(`Metrics report saved to: ${filePath}`);
    } catch (e) {
      logger.error('Error saving metrics report:', e.message);
    }
  }

  if (globalState.conversationLogger) {
    try {
      await globalState.conversationLogger.endSession();
    } catch (e) {
      logger.debug('Error closing conversation logger:', e.message);
    }
  }

  if (globalState.llmClient) {
    try {
      globalState.llmClient.close();
    } catch (e) {
      logger.debug('Error closing LLM client:', e.message);
    }
  }

  if (globalState.browser) {
    try {
      await closeBrowser(globalState.browser);
    } catch (e) {
      logger.debug('Error closing browser:', e.message);
    }
  }

  healthServer.close();
}

// Main function
async function main() {
  logger.info('=== Interview Bot Starting ===');
  logger.info(`Interview URL: ${INTERVIEW_URL || '<not set>'}`);
  logger.info(`Timeout: ${TIMEOUT_SECONDS} seconds`);

  // Validate required environment variables
  if (!INTERVIEW_URL) {
    logger.error('INTERVIEW_URL environment variable is required');
    process.exit(1);
  }

  if (!GEMINI_API_KEY) {
    logger.error('GEMINI_API_KEY environment variable is required');
    process.exit(1);
  }

  try {
    // Set up timeout
    globalState.timeoutId = setTimeout(async () => {
      logger.warn(`Interview timeout reached (${TIMEOUT_SECONDS}s), shutting down...`);
      await cleanup('timeout');
      process.exit(0);
    }, TIMEOUT_SECONDS * 1000);

    // Initialize conversation logger
    logger.info('Starting conversation logger...');
    globalState.conversationLogger = new ConversationLogger('./logs');
    await globalState.conversationLogger.startSession();

    // Initialize metrics collector
    logger.info('Starting metrics collector...');
    globalState.metricsCollector = createSafeMetrics({
      REPORT_DIRECTORY: './reports',
      CONSOLE_SUMMARY_ENABLED: true,
      TIMEOUT_SECONDS: TIMEOUT_SECONDS,
    }, logger);

    // Launch browser
    logger.info('Launching browser...');
    globalState.browser = await launchBrowser();
    globalState.page = await globalState.browser.newPage();

    // Set up audio devices in browser context
    logger.info('Setting up audio devices...');
    await setupAudioDevices(globalState.page, INTERVIEW_URL);

    // Navigate to interview
    logger.info(`Navigating to interview: ${INTERVIEW_URL}`);
    await navigateToInterview(globalState.page, INTERVIEW_URL);

    // Create LLM client its kind of experimental so dont mind, not used
    logger.info('Creating LLM client...');
    globalState.llmClient = createLLMClient({
      apiKey: GEMINI_API_KEY,
      logger,
    });

    // Create conversation manager
    const conversation = createConversation({
      llmClient: globalState.llmClient,
      logger,
    });

    // Inject automation script
    logger.info('Injecting automation script...');
    await injectAutomation(globalState.page, {
      password: INTERVIEW_PASSWORD,
      geminiApiKey: GEMINI_API_KEY,
      conversation,
      conversationLogger: globalState.conversationLogger,
      metricsCollector: globalState.metricsCollector,
      logger,
    });

    // Mark as healthy
    isHealthy = true;
    logger.info('✓ Interview bot is running');

    // Keep process alive
    await new Promise((resolve) => {
      // Handle page close
      globalState.page.on('close', () => {
        logger.info('Page closed');
        resolve();
      });

      // Handle browser disconnect
      globalState.browser.on('disconnected', () => {
        logger.info('Browser disconnected');
        resolve();
      });
    });

  } catch (error) {
    logger.error('Fatal error:', error.message);
    logger.debug(error.stack);
  } finally {
    await cleanup('normal');
  }
}

// Handle process signals
process.on('SIGTERM', async () => {
  logger.info('Received SIGTERM, shutting down...');
  await cleanup('sigterm');
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('Received SIGINT, shutting down...');
  await cleanup('sigint');
  process.exit(0);
});

process.on('uncaughtException', async (error) => {
  logger.error('Uncaught exception:', error.message);
  logger.debug(error.stack);
  await cleanup('uncaught_exception');
  process.exit(1);
});

process.on('unhandledRejection', async (reason, promise) => {
  logger.error('Unhandled rejection:', reason);
  await cleanup('unhandled_rejection');
  process.exit(1);
});

// Start the application
main().catch(async (error) => {
  logger.error('Main process error:', error.message);
  await cleanup('main_error');
  process.exit(1);
});

