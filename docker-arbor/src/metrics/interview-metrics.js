'use strict';

/**
 * Interview Metrics Module
 *
 * Main orchestrator class that coordinates all sub-modules,
 * receives all events, and exposes the public API for metrics collection.
 *
 * @module metrics/interview-metrics
 */

const { CompletionDetector, CompletionStatus } = require('./completion-detector');
const { TimingTracker, TurnState } = require('./timing-tracker');
const { InterruptionDetector, InterruptionType } = require('./interruption-detector');
const { ReportGenerator } = require('./report-generator');

/**
 * Default configuration
 */
const DEFAULT_CONFIG = {
  // Completion detection
  MIN_DURATION_SECONDS: 60,
  MIN_TURN_COUNT: 3,
  MAX_RECONNECT_ATTEMPTS: 5,
  TIMEOUT_SECONDS: 1800,
  FAREWELL_LOOKBACK_TURNS: 2,

  // Interruption detection
  MIN_OVERLAP_DURATION_MS: 200,
  BOT_START_GRACE_PERIOD_MS: 300,
  BOT_END_GRACE_PERIOD_MS: 500,
  FALSE_POSITIVE_THRESHOLD_MS: 100,

  // Timing thresholds for warnings
  MAX_REASONABLE_TTFB_MS: 5000,
  MAX_REASONABLE_TURN_MS: 120000,

  // Output
  REPORT_DIRECTORY: './reports',
  CONSOLE_SUMMARY_ENABLED: true,
  INCLUDE_RAW_DATA: false
};

/**
 * Interview Metrics class
 * Main orchestrator for all metrics collection
 */
class InterviewMetrics {
  /**
   * Creates a new InterviewMetrics instance
   * @param {Object} config - Configuration options
   * @param {Object} logger - Logger instance (defaults to console)
   */
  constructor(config = {}, logger = console) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.logger = logger;

    // Initialize sub-modules
    this.completionDetector = new CompletionDetector(this.config);
    this.timingTracker = new TimingTracker();
    this.interruptionDetector = new InterruptionDetector(this.config);
    this.reportGenerator = new ReportGenerator(this.config);

    // Session info
    this.sessionInfo = {
      sessionId: null,
      interviewUrl: null,
      startTimestamp: null,
      endTimestamp: null,
      durationSeconds: 0,
      geminiModel: null,
      reconnectAttempts: 0
    };

    // State tracking
    this.isRunning = false;
    this.endReason = null;

    // Error tracking
    this.errors = [];

    // Bot transcript accumulation for farewell detection
    this.botTranscripts = [];

    // Error counter for graceful degradation
    this.consecutiveErrors = 0;
    this.maxConsecutiveErrors = 5;
    this.enabled = true;
  }

  /**
   * Wraps a method call with error handling
   * @private
   */
  _safeCall(methodName, fn) {
    if (!this.enabled) return;

    try {
      fn();
      this.consecutiveErrors = 0; // Reset on success
    } catch (error) {
      this.consecutiveErrors++;
      this._recordError(methodName, error);

      if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
        this.logger.error('[Metrics] Too many consecutive errors, disabling metrics collection');
        this.enabled = false;
      }
    }
  }

  /**
   * Records an error
   * @private
   */
  _recordError(event, error, context = {}) {
    this.errors.push({
      timestamp: Date.now(),
      event,
      message: error.message || String(error),
      stack: error.stack,
      context,
      fatal: false
    });
    this.logger.error(`[Metrics] Error in ${event}:`, error.message);
  }

  // ============================================================
  // SESSION LIFECYCLE EVENTS
  // ============================================================

  /**
   * Called when the session starts
   * @param {string} sessionId - Unique session identifier
   * @param {Object} config - Session configuration
   */
  onSessionStart(sessionId, config = {}) {
    this._safeCall('onSessionStart', () => {
      this.sessionInfo.sessionId = sessionId || `sess_${Date.now()}`;
      this.sessionInfo.startTimestamp = Date.now();
      this.sessionInfo.interviewUrl = config.interviewUrl || null;
      this.sessionInfo.geminiModel = config.geminiModel || 'unknown';

      this.isRunning = true;
      this.logger.info(`[Metrics] Session started: ${this.sessionInfo.sessionId}`);
    });
  }

  /**
   * Called when the session ends
   * @param {string} reason - Why the session ended
   */
  onSessionEnd(reason = 'unknown') {
    this._safeCall('onSessionEnd', () => {
      this.sessionInfo.endTimestamp = Date.now();
      this.sessionInfo.durationSeconds = Math.round(
        (this.sessionInfo.endTimestamp - this.sessionInfo.startTimestamp) / 1000
      );

      this.endReason = reason;
      this.isRunning = false;

      this.logger.info(`[Metrics] Session ended: ${reason} (${this.sessionInfo.durationSeconds}s)`);
    });
  }

  // ============================================================
  // USER SPEECH EVENTS
  // ============================================================

  /**
   * Called when VAD detects user started speaking
   * @param {number} timestamp - Date.now() when speech started
   */
  onUserSpeechStart(timestamp = Date.now()) {
    this._safeCall('onUserSpeechStart', () => {
      this.timingTracker.onUserSpeechStart(timestamp);
      this.interruptionDetector.onUserSpeakingStart(timestamp);
      this.interruptionDetector.setTurnNumber(this.timingTracker.getCurrentTurnNumber());
    });
  }

  /**
   * Called when VAD detects user stopped speaking
   * @param {number} timestamp - Date.now() when silence detected
   */
  onUserSpeechEnd(timestamp = Date.now()) {
    this._safeCall('onUserSpeechEnd', () => {
      this.timingTracker.onUserSpeechEnd(timestamp);
      this.interruptionDetector.onUserSpeakingEnd(timestamp);
    });
  }

  /**
   * Called when user transcript is received
   * @param {string} text - What the user said
   */
  onUserTranscript(text) {
    this._safeCall('onUserTranscript', () => {
      this.timingTracker.setUserTranscript(text);
    });
  }

  // ============================================================
  // BOT RESPONSE EVENTS
  // ============================================================

  /**
   * Called when first audio data received from Gemini for this turn
   * @param {number} timestamp - Date.now() when first audio received
   */
  onFirstAudioReceived(timestamp = Date.now()) {
    this._safeCall('onFirstAudioReceived', () => {
      this.timingTracker.onFirstAudioReceived(timestamp);

      // Check for unusually slow response
      const turns = this.timingTracker.getTurns();
      const currentTurn = turns[turns.length - 1];
      if (currentTurn && currentTurn.ttfbMs > this.config.MAX_REASONABLE_TTFB_MS) {
        this.logger.warn(`[Metrics] Slow TTFB detected: ${currentTurn.ttfbMs}ms`);
      }
    });
  }

  /**
   * Called when browser starts playing response audio
   * @param {number} timestamp - Date.now() when playback started
   */
  onPlaybackStart(timestamp = Date.now()) {
    this._safeCall('onPlaybackStart', () => {
      this.timingTracker.onPlaybackStart(timestamp);
      this.interruptionDetector.onBotPlaybackStart(timestamp);
    });
  }

  /**
   * Called when browser finishes playing response audio (for each chunk)
   * @param {number} timestamp - Date.now() when playback ended
   * @param {number} chunkDurationMs - Duration of this audio chunk in ms
   */
  onPlaybackEnd(timestamp = Date.now(), chunkDurationMs = 0) {
    this._safeCall('onPlaybackEnd', () => {
      this.timingTracker.onPlaybackEnd(timestamp, '', chunkDurationMs);
      this.interruptionDetector.onBotPlaybackEnd(timestamp);
    });
  }

  /**
   * Called when bot transcript is received (thinking/internal text)
   * @param {string} text - What the bot's thinking process produced
   */
  onBotTranscript(text) {
    this._safeCall('onBotTranscript', () => {
      this.timingTracker.setBotThinkingTranscript(text);
      this.interruptionDetector.setBotTranscript(text);
      this.botTranscripts.push(text);
    });
  }

  /**
   * Called when bot SPOKEN transcript is received (actual audio words)
   * @param {string} text - What the bot actually spoke
   */
  onBotSpokenTranscript(text) {
    this._safeCall('onBotSpokenTranscript', () => {
      this.timingTracker.setBotTranscript(text);
    });
  }

  // ============================================================
  // CONNECTION EVENTS
  // ============================================================

  /**
   * Called when WebSocket connection is closed
   * @param {number} code - Close code
   * @param {string} reason - Close reason
   */
  onConnectionClosed(code, reason) {
    this._safeCall('onConnectionClosed', () => {
      this.logger.info(`[Metrics] Connection closed: ${code} - ${reason}`);

      if (!this.isRunning) return;

      // If unexpected close, record as error
      if (code !== 1000) {
        this._recordError('onConnectionClosed', new Error(`WebSocket closed: ${code} - ${reason}`), { code, reason });
      }
    });
  }

  /**
   * Called when a reconnection attempt is made
   * @param {number} attemptNumber - Which attempt this is
   */
  onReconnectAttempt(attemptNumber) {
    this._safeCall('onReconnectAttempt', () => {
      this.sessionInfo.reconnectAttempts = attemptNumber;
      this.logger.info(`[Metrics] Reconnection attempt: ${attemptNumber}`);
    });
  }

  /**
   * Called when an error occurs
   * @param {Error} error - The error
   * @param {string} context - Where the error occurred
   */
  onError(error, context = 'unknown') {
    this._safeCall('onError', () => {
      this._recordError(context, error, { fatal: false });
    });
  }

  /**
   * Called when a fatal error occurs
   * @param {Error} error - The error
   * @param {string} context - Where the error occurred
   */
  onFatalError(error, context = 'unknown') {
    // Don't wrap in safeCall - we want to record this even if metrics are disabled
    this.errors.push({
      timestamp: Date.now(),
      event: context,
      message: error.message || String(error),
      stack: error.stack,
      context: {},
      fatal: true
    });
    this.logger.error(`[Metrics] Fatal error in ${context}:`, error.message);
  }

  // ============================================================
  // REPORT GENERATION
  // ============================================================

  /**
   * Generates the complete interview metrics report
   * @returns {Object} The complete metrics report
   */
  generateReport() {
    // Ensure session is ended
    if (this.isRunning) {
      this.onSessionEnd('report_generated');
    }

    // Get completion status
    const completionInfo = this.completionDetector.detect({
      durationSeconds: this.sessionInfo.durationSeconds,
      turnCount: this.timingTracker.getCurrentTurnNumber(),
      reconnectAttempts: this.sessionInfo.reconnectAttempts,
      endReason: this.endReason,
      lastBotTranscripts: this.botTranscripts.slice(-this.config.FAREWELL_LOOKBACK_TURNS),
      errors: this.errors,
      isRunning: false
    });

    // Build complete report
    const turns = this.timingTracker.getTurns();

    // Create readable conversation transcript
    const conversation = turns
      .filter(t => t.userTranscript || t.botTranscript)
      .map(t => ({
        turn: t.turnNumber,
        interviewer: {
          speaker: 'Umi',
          text: t.userTranscript || null,
          durationMs: t.questionDurationMs,
          wordCount: t.userWordCount
        },
        interviewee: {
          speaker: 'Bot',
          text: t.botTranscript || null,
          durationMs: t.answerDurationMs,
          wordCount: t.botWordCount,
          ttfbMs: t.ttfbMs
        },
        hadInterruption: t.hadInterruption
      }));

    const report = {
      reportVersion: '1.0.0',
      generatedAt: new Date().toISOString(),

      session: { ...this.sessionInfo },
      completion: completionInfo,
      timing: this.timingTracker.getTimingStats(),
      interruptions: this.interruptionDetector.getMetrics(),

      // Human-readable conversation transcript
      conversation,

      // Detailed turn data (for debugging/analysis)
      turns,
      errors: this.errors
    };

    // Optionally include raw data
    if (this.config.INCLUDE_RAW_DATA) {
      report.raw = {
        botTranscripts: this.botTranscripts,
        timingState: this.timingTracker.getState(),
        interruptionState: this.interruptionDetector.getState()
      };
    }

    return report;
  }

  /**
   * Generates and saves the report to a file
   * @param {string} directory - Directory to save to (optional)
   * @returns {Object} Report with file path
   */
  async saveReport(directory = null) {
    const report = this.generateReport();
    const filePath = await this.reportGenerator.saveReport(
      report,
      directory || this.config.REPORT_DIRECTORY
    );

    if (this.config.CONSOLE_SUMMARY_ENABLED) {
      this.reportGenerator.printConsoleSummary(report);
      // Also print the conversation transcript
      console.log(this.reportGenerator.formatConversationTranscript(report));
    }

    return { report, filePath };
  }

  /**
   * Gets current metrics summary (for real-time monitoring)
   * @returns {Object} Current metrics state
   */
  getCurrentMetrics() {
    return {
      sessionId: this.sessionInfo.sessionId,
      isRunning: this.isRunning,
      durationSeconds: this.isRunning
        ? Math.round((Date.now() - this.sessionInfo.startTimestamp) / 1000)
        : this.sessionInfo.durationSeconds,
      turnCount: this.timingTracker.getCurrentTurnNumber(),
      interruptionCount: this.interruptionDetector.getMetrics().totalCount,
      errorCount: this.errors.length,
      timingState: this.timingTracker.getState(),
      lastResponseTTFB: this.timingTracker.getTimingStats().responseTimeTTFB.values.slice(-1)[0] || null
    };
  }

  /**
   * Resets all metrics (for a new session)
   */
  reset() {
    this.timingTracker.reset();
    this.interruptionDetector.reset();

    this.sessionInfo = {
      sessionId: null,
      interviewUrl: null,
      startTimestamp: null,
      endTimestamp: null,
      durationSeconds: 0,
      geminiModel: null,
      reconnectAttempts: 0
    };

    this.isRunning = false;
    this.endReason = null;
    this.errors = [];
    this.botTranscripts = [];
    this.consecutiveErrors = 0;
    this.enabled = true;
  }
}

/**
 * Creates a safe wrapper around InterviewMetrics
 * that catches all errors and prevents them from affecting the interview
 *
 * @param {Object} config - Configuration options
 * @param {Object} logger - Logger instance
 * @returns {InterviewMetrics} Safe metrics instance
 */
function createSafeMetrics(config = {}, logger = console) {
  const metrics = new InterviewMetrics(config, logger);

  // Create a proxy that wraps all method calls
  return new Proxy(metrics, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value === 'function' && prop !== 'constructor') {
        return function (...args) {
          try {
            return value.apply(target, args);
          } catch (error) {
            logger.error(`[SafeMetrics] Error in ${prop}:`, error.message);
            return null;
          }
        };
      }
      return value;
    }
  });
}

module.exports = {
  InterviewMetrics,
  createSafeMetrics,
  DEFAULT_CONFIG,
  CompletionStatus,
  TurnState,
  InterruptionType
};
