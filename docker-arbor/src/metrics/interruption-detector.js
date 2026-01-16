'use strict';

/**
 * Interruption Detector Module
 *
 * Uses a state machine to detect when user and bot speech overlap.
 * Classifies interruptions and tracks their duration.
 *
 * @module metrics/interruption-detector
 */

/**
 * Interruption type enum
 * @readonly
 * @enum {string}
 */
const InterruptionType = {
  USER_INTERRUPTED_BOT: 'USER_INTERRUPTED_BOT',
  BOT_INTERRUPTED_USER: 'BOT_INTERRUPTED_USER',
  MUTUAL_OVERLAP: 'MUTUAL_OVERLAP',
  FALSE_POSITIVE: 'FALSE_POSITIVE'
};

/**
 * State enum for the interruption state machine
 * @readonly
 * @enum {string}
 */
const State = {
  IDLE: 'IDLE',
  USER_SPEAKING: 'USER_SPEAKING',
  BOT_PLAYING: 'BOT_PLAYING',
  INTERRUPTION: 'INTERRUPTION'
};

/**
 * Default configuration for interruption detection
 */
const DEFAULT_CONFIG = {
  MIN_OVERLAP_DURATION_MS: 200,
  BOT_START_GRACE_PERIOD_MS: 300,
  BOT_END_GRACE_PERIOD_MS: 500,
  FALSE_POSITIVE_THRESHOLD_MS: 100
};

/**
 * Interruption Detector class
 * State machine for detecting overlapping speech
 */
class InterruptionDetector {
  /**
   * Creates a new InterruptionDetector
   * @param {Object} config - Configuration options
   */
  constructor(config = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };

    // State machine
    this.state = State.IDLE;

    // Timestamps
    this.userSpeakingStartTime = null;
    this.botPlaybackStartTime = null;
    this.interruptionStartTime = null;

    // Tracking
    this.interruptions = [];
    this.interruptionCounter = 0;

    // Context for current interruption
    this.currentBotTranscript = '';
    this.currentUserTranscript = '';
    this.currentTurnNumber = 0;
  }

  /**
   * Sets the current turn number (for context)
   * @param {number} turnNumber
   */
  setTurnNumber(turnNumber) {
    this.currentTurnNumber = turnNumber;
  }

  /**
   * Sets the current bot transcript (for context)
   * @param {string} transcript
   */
  setBotTranscript(transcript) {
    this.currentBotTranscript = transcript;
  }

  /**
   * Called when user starts speaking (VAD voice detected)
   * @param {number} timestamp - When user started
   */
  onUserSpeakingStart(timestamp) {
    this.userSpeakingStartTime = timestamp;

    switch (this.state) {
      case State.IDLE:
        this.state = State.USER_SPEAKING;
        break;

      case State.BOT_PLAYING:
        // Check if within grace period at end of bot speech
        // (user might start slightly early anticipating end)
        const botPlayingDuration = timestamp - this.botPlaybackStartTime;

        // User started speaking while bot is playing - this is an interruption
        this.state = State.INTERRUPTION;
        this.interruptionStartTime = timestamp;
        break;

      case State.USER_SPEAKING:
        // Already speaking, ignore (might be re-detection)
        break;

      case State.INTERRUPTION:
        // Already in interruption state
        break;
    }
  }

  /**
   * Called when user stops speaking (VAD silence)
   * @param {number} timestamp - When user stopped
   * @param {string} transcript - What user said after interruption
   */
  onUserSpeakingEnd(timestamp, transcript = '') {
    this.currentUserTranscript = transcript;

    switch (this.state) {
      case State.USER_SPEAKING:
        this.state = State.IDLE;
        this.userSpeakingStartTime = null;
        break;

      case State.INTERRUPTION:
        // User stopped but bot might still be playing
        if (this.botPlaybackStartTime) {
          // Resolve the interruption
          this._resolveInterruption(timestamp, 'user_stopped');
          this.state = State.BOT_PLAYING;
        } else {
          this._resolveInterruption(timestamp, 'user_stopped');
          this.state = State.IDLE;
        }
        this.userSpeakingStartTime = null;
        break;

      case State.IDLE:
      case State.BOT_PLAYING:
        // Unexpected, but handle gracefully
        this.userSpeakingStartTime = null;
        break;
    }
  }

  /**
   * Called when bot audio playback starts
   * @param {number} timestamp - When bot audio began
   */
  onBotPlaybackStart(timestamp) {
    this.botPlaybackStartTime = timestamp;

    switch (this.state) {
      case State.IDLE:
        this.state = State.BOT_PLAYING;
        break;

      case State.USER_SPEAKING:
        // Bot started while user is speaking - unusual (likely a bug or edge case)
        // Check grace period
        const userSpeakingDuration = timestamp - this.userSpeakingStartTime;
        if (userSpeakingDuration < this.config.BOT_START_GRACE_PERIOD_MS) {
          // Very short user speech before bot started - might be false positive
          this.state = State.BOT_PLAYING;
        } else {
          // Bot interrupted user
          this.state = State.INTERRUPTION;
          this.interruptionStartTime = timestamp;
        }
        break;

      case State.BOT_PLAYING:
        // Already playing, might be new audio chunk
        break;

      case State.INTERRUPTION:
        // Already in interruption
        break;
    }
  }

  /**
   * Called when bot audio playback ends
   * @param {number} timestamp - When bot audio finished
   */
  onBotPlaybackEnd(timestamp) {
    switch (this.state) {
      case State.BOT_PLAYING:
        this.state = State.IDLE;
        this.botPlaybackStartTime = null;
        break;

      case State.INTERRUPTION:
        // Bot stopped during interruption
        if (this.userSpeakingStartTime) {
          // User still speaking
          this._resolveInterruption(timestamp, 'bot_stopped');
          this.state = State.USER_SPEAKING;
        } else {
          this._resolveInterruption(timestamp, 'bot_stopped');
          this.state = State.IDLE;
        }
        this.botPlaybackStartTime = null;
        break;

      case State.IDLE:
      case State.USER_SPEAKING:
        // Unexpected, but handle gracefully
        this.botPlaybackStartTime = null;
        break;
    }
  }

  /**
   * Resolves a detected interruption and classifies it
   * @private
   */
  _resolveInterruption(endTimestamp, resolution) {
    if (!this.interruptionStartTime) return;

    const overlapDuration = endTimestamp - this.interruptionStartTime;

    // Check if this is a false positive (very short overlap)
    if (overlapDuration < this.config.FALSE_POSITIVE_THRESHOLD_MS) {
      // Too short - likely timing noise
      this.interruptionStartTime = null;
      return;
    }

    // Check minimum overlap duration
    if (overlapDuration < this.config.MIN_OVERLAP_DURATION_MS) {
      // Below threshold - record as false positive for stats
      this._recordInterruption(InterruptionType.FALSE_POSITIVE, overlapDuration, endTimestamp);
      this.interruptionStartTime = null;
      return;
    }

    // Classify the interruption based on who stopped first and context
    let type;
    if (resolution === 'user_stopped') {
      // User was speaking while bot was playing, user stopped first
      type = InterruptionType.USER_INTERRUPTED_BOT;
    } else if (resolution === 'bot_stopped') {
      // Bot was playing while user was speaking, bot stopped first
      type = InterruptionType.BOT_INTERRUPTED_USER;
    } else {
      type = InterruptionType.MUTUAL_OVERLAP;
    }

    this._recordInterruption(type, overlapDuration, endTimestamp);
    this.interruptionStartTime = null;
  }

  /**
   * Records an interruption event
   * @private
   */
  _recordInterruption(type, overlapDurationMs, endTimestamp) {
    this.interruptionCounter++;

    const interruption = {
      id: `int_${String(this.interruptionCounter).padStart(3, '0')}`,
      type,
      timestamp: this.interruptionStartTime,
      overlapDurationMs,
      turnNumber: this.currentTurnNumber,
      botTranscriptAtInterruption: this._truncateMiddle(this.currentBotTranscript, 100),
      userTranscriptAfterInterruption: this.currentUserTranscript,
      context: {
        resolution: endTimestamp,
        userSpeakingStart: this.userSpeakingStartTime,
        botPlaybackStart: this.botPlaybackStartTime
      }
    };

    this.interruptions.push(interruption);
  }

  /**
   * Truncates a string from the middle, keeping start and end
   * @private
   */
  _truncateMiddle(str, maxLength) {
    if (!str || str.length <= maxLength) return str;
    const halfLength = Math.floor((maxLength - 3) / 2);
    return str.slice(0, halfLength) + '...' + str.slice(-halfLength);
  }

  /**
   * Gets all detected interruptions
   * @returns {Array<Object>}
   */
  getInterruptions() {
    return [...this.interruptions];
  }

  /**
   * Gets interruption metrics summary
   * @returns {Object}
   */
  getMetrics() {
    const allInterruptions = this.interruptions;
    const validInterruptions = allInterruptions.filter(
      i => i.type !== InterruptionType.FALSE_POSITIVE
    );

    const totalOverlapDuration = validInterruptions.reduce(
      (sum, i) => sum + i.overlapDurationMs, 0
    );

    return {
      totalCount: validInterruptions.length,
      userInterruptedBotCount: validInterruptions.filter(
        i => i.type === InterruptionType.USER_INTERRUPTED_BOT
      ).length,
      botInterruptedUserCount: validInterruptions.filter(
        i => i.type === InterruptionType.BOT_INTERRUPTED_USER
      ).length,
      mutualOverlapCount: validInterruptions.filter(
        i => i.type === InterruptionType.MUTUAL_OVERLAP
      ).length,
      falsePositiveCount: allInterruptions.filter(
        i => i.type === InterruptionType.FALSE_POSITIVE
      ).length,
      averageOverlapDurationMs: validInterruptions.length > 0
        ? Math.round(totalOverlapDuration / validInterruptions.length)
        : 0,
      details: validInterruptions
    };
  }

  /**
   * Gets the current state
   * @returns {State}
   */
  getState() {
    return this.state;
  }

  /**
   * Resets the detector
   */
  reset() {
    this.state = State.IDLE;
    this.userSpeakingStartTime = null;
    this.botPlaybackStartTime = null;
    this.interruptionStartTime = null;
    this.interruptions = [];
    this.interruptionCounter = 0;
    this.currentBotTranscript = '';
    this.currentUserTranscript = '';
    this.currentTurnNumber = 0;
  }
}

module.exports = {
  InterruptionDetector,
  InterruptionType,
  State,
  DEFAULT_CONFIG
};
