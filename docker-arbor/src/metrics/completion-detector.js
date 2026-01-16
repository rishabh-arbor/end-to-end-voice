'use strict';

/**
 * Completion Detector Module
 *
 * Determines whether an interview completed successfully or failed,
 * with detailed status codes and confidence scoring.
 *
 * @module metrics/completion-detector
 */

/**
 * Completion status enum
 * @readonly
 * @enum {string}
 */
const CompletionStatus = {
  COMPLETED: 'COMPLETED',
  INCOMPLETE_CONNECTION_FAILED: 'INCOMPLETE_CONNECTION_FAILED',
  INCOMPLETE_TIMEOUT: 'INCOMPLETE_TIMEOUT',
  INCOMPLETE_BROWSER_CRASH: 'INCOMPLETE_BROWSER_CRASH',
  INCOMPLETE_USER_ENDED: 'INCOMPLETE_USER_ENDED',
  INCOMPLETE_ERROR: 'INCOMPLETE_ERROR',
  INCOMPLETE_INSUFFICIENT_TURNS: 'INCOMPLETE_INSUFFICIENT_TURNS',
  INCOMPLETE_TOO_SHORT: 'INCOMPLETE_TOO_SHORT',
  IN_PROGRESS: 'IN_PROGRESS',
  UNKNOWN: 'UNKNOWN'
};

/**
 * Farewell phrases that indicate natural interview ending
 * Case-insensitive matching, partial matching allowed
 */
const FAREWELL_PHRASES = [
  'thank you for your time',
  'thanks for interviewing',
  'that concludes',
  'end of the interview',
  'goodbye',
  'have a great day',
  'we\'ll be in touch',
  'that\'s all the questions',
  'interview is complete',
  'appreciate your time',
  'thank you for joining',
  'that wraps up',
  'this concludes our',
  'best of luck',
  'take care',
  'nice meeting you',
  'nice talking to you'
];

/**
 * Default configuration for completion detection
 */
const DEFAULT_CONFIG = {
  MIN_DURATION_SECONDS: 60,
  MIN_TURN_COUNT: 3,
  MAX_RECONNECT_ATTEMPTS: 5,
  TIMEOUT_SECONDS: 1800,
  FAREWELL_LOOKBACK_TURNS: 2
};

/**
 * Completion Detector class
 * Analyzes session data to determine interview completion status
 */
class CompletionDetector {
  /**
   * Creates a new CompletionDetector
   * @param {Object} config - Configuration options
   */
  constructor(config = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Detects farewell phrases in transcripts
   *
   * @param {string[]} transcripts - Array of transcript strings to check
   * @returns {string[]} Array of detected farewell phrases
   */
  detectFarewellPhrases(transcripts) {
    const detected = [];

    for (const transcript of transcripts) {
      if (!transcript) continue;
      const lowerTranscript = transcript.toLowerCase();

      for (const phrase of FAREWELL_PHRASES) {
        if (lowerTranscript.includes(phrase) && !detected.includes(phrase)) {
          detected.push(phrase);
        }
      }
    }

    return detected;
  }

  /**
   * Determines the interview completion status
   *
   * @param {Object} sessionData - Collected session metrics
   * @param {number} sessionData.durationSeconds - Total session duration
   * @param {number} sessionData.turnCount - Number of Q&A turns
   * @param {number} sessionData.reconnectAttempts - Number of WebSocket reconnects
   * @param {string} sessionData.endReason - Why the session ended
   * @param {string[]} sessionData.lastBotTranscripts - Last N bot transcripts
   * @param {Object[]} sessionData.errors - Array of errors encountered
   * @param {boolean} sessionData.isRunning - Whether session is still active
   *
   * @returns {Object} Completion info with status, reason, and confidence
   */
  detect(sessionData) {
    const {
      durationSeconds = 0,
      turnCount = 0,
      reconnectAttempts = 0,
      endReason = '',
      lastBotTranscripts = [],
      errors = [],
      isRunning = false
    } = sessionData;

    // If still running, return in progress
    if (isRunning) {
      return {
        status: CompletionStatus.IN_PROGRESS,
        reason: 'Interview is still in progress',
        confidence: 1.0,
        naturalEnding: false,
        farewellPhrasesDetected: [],
        totalTurns: turnCount,
        metMinimumDuration: durationSeconds >= this.config.MIN_DURATION_SECONDS,
        metMinimumTurns: turnCount >= this.config.MIN_TURN_COUNT
      };
    }

    // Check for explicit error conditions first
    const errorResult = this._checkErrorConditions(sessionData);
    if (errorResult) {
      return errorResult;
    }

    // Check minimum duration
    const metMinimumDuration = durationSeconds >= this.config.MIN_DURATION_SECONDS;
    if (!metMinimumDuration) {
      return {
        status: CompletionStatus.INCOMPLETE_TOO_SHORT,
        reason: `Session duration (${Math.round(durationSeconds)}s) is below minimum (${this.config.MIN_DURATION_SECONDS}s)`,
        confidence: 0.9,
        naturalEnding: false,
        farewellPhrasesDetected: [],
        totalTurns: turnCount,
        metMinimumDuration: false,
        metMinimumTurns: turnCount >= this.config.MIN_TURN_COUNT
      };
    }

    // Check minimum turn count
    const metMinimumTurns = turnCount >= this.config.MIN_TURN_COUNT;
    if (!metMinimumTurns) {
      return {
        status: CompletionStatus.INCOMPLETE_INSUFFICIENT_TURNS,
        reason: `Only ${turnCount} turns completed, minimum is ${this.config.MIN_TURN_COUNT}`,
        confidence: 0.85,
        naturalEnding: false,
        farewellPhrasesDetected: [],
        totalTurns: turnCount,
        metMinimumDuration: true,
        metMinimumTurns: false
      };
    }

    // Check for natural ending (farewell phrases)
    const transcriptsToCheck = lastBotTranscripts.slice(-this.config.FAREWELL_LOOKBACK_TURNS);
    const farewellPhrasesDetected = this.detectFarewellPhrases(transcriptsToCheck);
    const naturalEnding = farewellPhrasesDetected.length > 0;

    // Calculate confidence based on various factors
    let confidence = 0.5; // Base confidence

    if (naturalEnding) {
      confidence += 0.3; // Farewell detected
    }

    if (metMinimumDuration && durationSeconds >= this.config.MIN_DURATION_SECONDS * 2) {
      confidence += 0.1; // Well above minimum duration
    }

    if (metMinimumTurns && turnCount >= this.config.MIN_TURN_COUNT * 2) {
      confidence += 0.1; // Well above minimum turns
    }

    if (endReason === 'natural' || endReason === 'completed') {
      confidence += 0.1; // Explicit completion signal
    }

    if (errors.length === 0) {
      confidence += 0.05; // No errors
    }

    // Cap confidence at 1.0
    confidence = Math.min(1.0, confidence);

    return {
      status: CompletionStatus.COMPLETED,
      reason: naturalEnding
        ? 'Interview ended naturally with farewell phrases detected'
        : 'Interview completed all minimum requirements',
      confidence,
      naturalEnding,
      farewellPhrasesDetected,
      totalTurns: turnCount,
      metMinimumDuration: true,
      metMinimumTurns: true
    };
  }

  /**
   * Checks for explicit error conditions
   * @private
   */
  _checkErrorConditions(sessionData) {
    const {
      reconnectAttempts = 0,
      endReason = '',
      errors = [],
      turnCount = 0,
      durationSeconds = 0
    } = sessionData;

    // Connection failed after max attempts
    if (reconnectAttempts >= this.config.MAX_RECONNECT_ATTEMPTS) {
      return {
        status: CompletionStatus.INCOMPLETE_CONNECTION_FAILED,
        reason: `WebSocket connection failed after ${reconnectAttempts} reconnection attempts`,
        confidence: 0.95,
        naturalEnding: false,
        farewellPhrasesDetected: [],
        totalTurns: turnCount,
        metMinimumDuration: durationSeconds >= this.config.MIN_DURATION_SECONDS,
        metMinimumTurns: turnCount >= this.config.MIN_TURN_COUNT
      };
    }

    // Timeout
    if (endReason === 'timeout' || durationSeconds >= this.config.TIMEOUT_SECONDS) {
      return {
        status: CompletionStatus.INCOMPLETE_TIMEOUT,
        reason: `Session timed out after ${Math.round(durationSeconds)} seconds`,
        confidence: 0.95,
        naturalEnding: false,
        farewellPhrasesDetected: [],
        totalTurns: turnCount,
        metMinimumDuration: durationSeconds >= this.config.MIN_DURATION_SECONDS,
        metMinimumTurns: turnCount >= this.config.MIN_TURN_COUNT
      };
    }

    // Browser crash
    if (endReason === 'browser_crash' || endReason === 'navigation_failed') {
      return {
        status: CompletionStatus.INCOMPLETE_BROWSER_CRASH,
        reason: `Browser crashed or navigation failed: ${endReason}`,
        confidence: 0.95,
        naturalEnding: false,
        farewellPhrasesDetected: [],
        totalTurns: turnCount,
        metMinimumDuration: durationSeconds >= this.config.MIN_DURATION_SECONDS,
        metMinimumTurns: turnCount >= this.config.MIN_TURN_COUNT
      };
    }

    // User ended prematurely
    if (endReason === 'user_ended' || endReason === 'user_cancelled') {
      return {
        status: CompletionStatus.INCOMPLETE_USER_ENDED,
        reason: 'User or interviewer ended the session prematurely',
        confidence: 0.9,
        naturalEnding: false,
        farewellPhrasesDetected: [],
        totalTurns: turnCount,
        metMinimumDuration: durationSeconds >= this.config.MIN_DURATION_SECONDS,
        metMinimumTurns: turnCount >= this.config.MIN_TURN_COUNT
      };
    }

    // Generic error
    if (endReason === 'error' || errors.some(e => e.fatal)) {
      const fatalError = errors.find(e => e.fatal);
      return {
        status: CompletionStatus.INCOMPLETE_ERROR,
        reason: fatalError
          ? `Fatal error: ${fatalError.message}`
          : 'Session ended due to an error',
        confidence: 0.9,
        naturalEnding: false,
        farewellPhrasesDetected: [],
        totalTurns: turnCount,
        metMinimumDuration: durationSeconds >= this.config.MIN_DURATION_SECONDS,
        metMinimumTurns: turnCount >= this.config.MIN_TURN_COUNT
      };
    }

    return null; // No error condition found
  }
}

module.exports = {
  CompletionDetector,
  CompletionStatus,
  FAREWELL_PHRASES,
  DEFAULT_CONFIG
};
