'use strict';

/**
 * Timing Tracker Module
 *
 * Tracks all timing-related metrics for interview turns:
 * - Question duration (user speaking time)
 * - Response time (TTFB and playback latency)
 * - Answer duration (bot speaking time)
 * - Turn gaps (silence between turns)
 *
 * @module metrics/timing-tracker
 */

const { computeStatistics, clampNonNegative } = require('./statistics');

/**
 * Turn state enum
 * @readonly
 * @enum {string}
 */
const TurnState = {
  IDLE: 'IDLE',
  USER_SPEAKING: 'USER_SPEAKING',
  WAITING_FOR_RESPONSE: 'WAITING_FOR_RESPONSE',
  BOT_RESPONDING: 'BOT_RESPONDING'
};

/**
 * Timing Tracker class
 * Tracks timestamps and computes timing metrics for each turn
 */
class TimingTracker {
  constructor() {
    // Current state
    this.state = TurnState.IDLE;
    this.currentTurnNumber = 0;

    // Current turn timestamps
    this.currentTurn = this._createEmptyTurn();

    // Completed turns
    this.turns = [];

    // Raw timing values for aggregate statistics
    this.questionTimes = [];
    this.responseTimesTTFB = [];
    this.responseTimesPlayback = [];
    this.answerDurations = [];
    this.turnGaps = [];
    this.totalTurnTimes = [];

    // Track first turn specially
    this.firstResponseTTFB = null;
    this.firstResponsePlayback = null;

    // Last turn end time for gap calculation
    this.lastTurnEndTime = null;

    // Track the turn number that should receive user transcripts
    // (transcripts often arrive async, after we've started a new turn)
    this.transcriptTargetTurnNumber = 0;

    // Audio chunk debouncing - accumulate chunks before saving turn
    this.audioBuffer = {
      isBuffering: false,
      chunks: [],
      totalDurationMs: 0,
      firstChunkTimestamp: null,
      debounceTimer: null
    };

    // Transcript buffers for accumulating during audio playback
    this.pendingUserTranscript = '';
    this.pendingBotTranscript = '';

    // Debounce timeout in milliseconds
    this.AUDIO_DEBOUNCE_MS = 500;
  }

  /**
   * Creates an empty turn object
   * @private
   */
  _createEmptyTurn() {
    return {
      turnNumber: 0,
      questionStartTimestamp: null,
      questionEndTimestamp: null,
      questionDurationMs: null,
      responseStartTimestamp: null,
      playbackStartTimestamp: null,
      playbackEndTimestamp: null,
      ttfbMs: null,
      playbackLatencyMs: null,
      answerDurationMs: null,
      gapToNextTurnMs: null,
      userTranscript: '',
      botTranscript: '',
      botThinkingTranscript: '',  // Internal reasoning (not spoken)
      userWordCount: 0,
      botWordCount: 0,
      hadInterruption: false,
      interruptionId: null
    };
  }

  /**
   * Called when VAD detects user started speaking
   * @param {number} timestamp - Date.now() when speech started
   */
  onUserSpeechStart(timestamp) {
    console.log(`[TimingTracker] onUserSpeechStart: currentTurn=${this.currentTurnNumber}, state=${this.state}, pendingDebounce=${!!this.audioBuffer.debounceTimer}`);

    // If we have a pending audio response, finalize it immediately
    // (user started speaking before debounce timer fired)
    if (this.audioBuffer.debounceTimer) {
      console.log(`[TimingTracker] User started speaking - finalizing pending audio response`);
      clearTimeout(this.audioBuffer.debounceTimer);
      this._finalizeAudioResponse(this.currentTurn.playbackEndTimestamp || timestamp);
    }

    // Calculate gap from previous turn if applicable
    // Note: Don't require IDLE state - gaps can happen even with rapid turn transitions
    if (this.lastTurnEndTime) {
      const gap = clampNonNegative(timestamp - this.lastTurnEndTime);
      if (gap > 0 && gap < 300000) { // Ignore gaps > 5 minutes (likely session pause)
        this.turnGaps.push(gap);

        // Update previous turn's gap
        if (this.turns.length > 0) {
          this.turns[this.turns.length - 1].gapToNextTurnMs = gap;
        }
      }
    }

    // Start new turn
    this.currentTurnNumber++;
    this.currentTurn = this._createEmptyTurn();
    this.currentTurn.turnNumber = this.currentTurnNumber;
    this.currentTurn.questionStartTimestamp = timestamp;

    // Mark this turn as the target for incoming user transcripts
    // Note: We set this here so new transcripts go to the new turn
    // But transcripts for the previous turn may still be arriving -
    // those will be handled by setUserTranscript checking saved turns
    this.transcriptTargetTurnNumber = this.currentTurnNumber;

    this.state = TurnState.USER_SPEAKING;
  }

  /**
   * Called when VAD detects user stopped speaking (silence threshold met)
   * @param {number} timestamp - Date.now() when silence detected
   * @param {string} transcript - What user said (from inputTranscription)
   */
  onUserSpeechEnd(timestamp, transcript = '') {
    if (this.state !== TurnState.USER_SPEAKING) {
      // Out of order event, try to handle gracefully
      if (!this.currentTurn.questionStartTimestamp) {
        // No speech start recorded, estimate it
        this.currentTurn.questionStartTimestamp = timestamp - 1000; // Assume 1s of speech
      }
    }

    this.currentTurn.questionEndTimestamp = timestamp;
    this.currentTurn.questionDurationMs = clampNonNegative(
      timestamp - this.currentTurn.questionStartTimestamp
    );
    // Only set transcript if provided and current is empty (don't overwrite accumulated)
    if (transcript && !this.currentTurn.userTranscript) {
      this.currentTurn.userTranscript = transcript;
      this.currentTurn.userWordCount = this._countWords(transcript);
    }

    this.questionTimes.push(this.currentTurn.questionDurationMs);
    this.state = TurnState.WAITING_FOR_RESPONSE;
  }

  /**
   * Called when first audio data received from Gemini for this turn
   * @param {number} timestamp - Date.now() when first modelTurn with audio received
   */
  onFirstAudioReceived(timestamp) {
    // Ignore if we're already responding (prevents spurious turns from multiple audio flushes)
    if (this.state === TurnState.BOT_RESPONDING) {
      return;
    }

    if (this.state === TurnState.IDLE) {
      // Bot speaking without user prompt (e.g., greeting)
      this.currentTurnNumber++;
      this.currentTurn = this._createEmptyTurn();
      this.currentTurn.turnNumber = this.currentTurnNumber;
    }

    this.currentTurn.responseStartTimestamp = timestamp;

    // Calculate TTFB
    // If questionEndTimestamp is null but we have questionStartTimestamp,
    // it means Gemini started responding before we detected end of user speech.
    // In this case, set questionEndTimestamp to now (TTFB will be ~0ms)
    if (!this.currentTurn.questionEndTimestamp && this.currentTurn.questionStartTimestamp) {
      this.currentTurn.questionEndTimestamp = timestamp;
      this.currentTurn.questionDurationMs = clampNonNegative(
        timestamp - this.currentTurn.questionStartTimestamp
      );
      this.questionTimes.push(this.currentTurn.questionDurationMs);
    }

    if (this.currentTurn.questionEndTimestamp) {
      this.currentTurn.ttfbMs = clampNonNegative(
        timestamp - this.currentTurn.questionEndTimestamp
      );
      this.responseTimesTTFB.push(this.currentTurn.ttfbMs);

      // Track first response specially
      if (this.firstResponseTTFB === null) {
        this.firstResponseTTFB = this.currentTurn.ttfbMs;
      }
    }

    this.state = TurnState.BOT_RESPONDING;
  }

  /**
   * Called when browser starts playing the response audio
   * @param {number} timestamp - Date.now() when playback began
   */
  onPlaybackStart(timestamp) {
    console.log(`[TimingTracker] onPlaybackStart: turn=${this.currentTurnNumber}, state=${this.state}, alreadyPlaying=${!!this.currentTurn.playbackStartTimestamp}`);

    // Clear any pending debounce timer - we're getting more audio
    if (this.audioBuffer.debounceTimer) {
      console.log(`[TimingTracker] Clearing debounce timer - more audio arriving`);
      clearTimeout(this.audioBuffer.debounceTimer);
      this.audioBuffer.debounceTimer = null;
    }

    // Start buffering if not already
    if (!this.audioBuffer.isBuffering) {
      console.log(`[TimingTracker] Starting audio buffering`);
      this.audioBuffer.isBuffering = true;
      this.audioBuffer.chunks = [];
      this.audioBuffer.totalDurationMs = 0;
      this.audioBuffer.firstChunkTimestamp = timestamp;
    }

    // Only record first playback start for this turn (ignore subsequent audio flushes)
    if (this.currentTurn.playbackStartTimestamp) {
      console.log(`[TimingTracker] Ignoring subsequent playback start (already recorded)`);
      return;
    }

    this.currentTurn.playbackStartTimestamp = timestamp;

    // Calculate playback latency if we have a question end time
    if (this.currentTurn.questionEndTimestamp) {
      this.currentTurn.playbackLatencyMs = clampNonNegative(
        timestamp - this.currentTurn.questionEndTimestamp
      );
      this.responseTimesPlayback.push(this.currentTurn.playbackLatencyMs);

      // Track first response specially
      if (this.firstResponsePlayback === null) {
        this.firstResponsePlayback = this.currentTurn.playbackLatencyMs;
      }
    }

    this.state = TurnState.BOT_RESPONDING;
  }

  /**
   * Called when browser finishes playing the response audio (for each chunk)
   * Uses debouncing to wait for all chunks before finalizing the turn
   * @param {number} timestamp - Date.now() when playback ended
   * @param {string} transcript - What bot said (from outputTranscription)
   * @param {number} chunkDurationMs - Duration of this audio chunk in ms
   */
  onPlaybackEnd(timestamp, transcript = '', chunkDurationMs = 0) {
    console.log(`[TimingTracker] onPlaybackEnd: turn=${this.currentTurnNumber}, state=${this.state}, chunkDurationMs=${chunkDurationMs}, isBuffering=${this.audioBuffer.isBuffering}, totalChunks=${this.audioBuffer.chunks.length}`);

    // Accumulate chunk info
    if (this.audioBuffer.isBuffering) {
      this.audioBuffer.chunks.push({ timestamp, durationMs: chunkDurationMs });
      this.audioBuffer.totalDurationMs += chunkDurationMs;
      console.log(`[TimingTracker] Accumulated chunk: totalDurationMs=${this.audioBuffer.totalDurationMs}, chunks=${this.audioBuffer.chunks.length}`);
    }

    // Accumulate transcript
    if (transcript) {
      if (this.pendingBotTranscript) {
        this.pendingBotTranscript += ' ' + transcript.trim();
      } else {
        this.pendingBotTranscript = transcript.trim();
      }
    }

    // Update current turn's end timestamp (will be updated with each chunk)
    this.currentTurn.playbackEndTimestamp = timestamp;

    // Clear existing debounce timer
    if (this.audioBuffer.debounceTimer) {
      clearTimeout(this.audioBuffer.debounceTimer);
      console.log(`[TimingTracker] Cleared existing debounce timer`);
    }

    // Set new debounce timer - finalize turn after silence
    console.log(`[TimingTracker] Setting debounce timer for ${this.AUDIO_DEBOUNCE_MS}ms`);
    this.audioBuffer.debounceTimer = setTimeout(() => {
      this._finalizeAudioResponse(timestamp);
    }, this.AUDIO_DEBOUNCE_MS);
  }

  /**
   * Finalizes the audio response after debounce period
   * Called when no new audio chunks arrive within AUDIO_DEBOUNCE_MS
   * @private
   * @param {number} lastTimestamp - Timestamp of last audio chunk
   */
  _finalizeAudioResponse(lastTimestamp) {
    console.log(`[TimingTracker] _finalizeAudioResponse: turn=${this.currentTurnNumber}, totalChunks=${this.audioBuffer.chunks.length}, totalDurationMs=${this.audioBuffer.totalDurationMs}`);

    // Clear debounce state
    this.audioBuffer.debounceTimer = null;
    this.audioBuffer.isBuffering = false;

    const timestamp = lastTimestamp || Date.now();
    this.lastTurnEndTime = timestamp;

    // Calculate answer duration using accumulated audio duration if available
    if (this.currentTurn.playbackStartTimestamp) {
      // Use accumulated audio duration if we have it, otherwise calculate from timestamps
      const answerDuration = this.audioBuffer.totalDurationMs > 0
        ? this.audioBuffer.totalDurationMs
        : clampNonNegative(timestamp - this.currentTurn.playbackStartTimestamp);

      this.currentTurn.answerDurationMs = answerDuration;
      this.answerDurations.push(answerDuration);
    }

    // Calculate total turn time
    if (this.currentTurn.questionStartTimestamp) {
      const totalTime = clampNonNegative(
        timestamp - this.currentTurn.questionStartTimestamp
      );
      this.totalTurnTimes.push(totalTime);
    }

    // Apply accumulated transcripts
    if (this.pendingBotTranscript) {
      this.currentTurn.botTranscript = this.pendingBotTranscript;
      this.currentTurn.botWordCount = this._countWords(this.pendingBotTranscript);
    }
    if (this.pendingUserTranscript) {
      this.currentTurn.userTranscript = this.pendingUserTranscript;
      this.currentTurn.userWordCount = this._countWords(this.pendingUserTranscript);
    }

    // Save completed turn (with deduplication by turn number)
    const existingIdx = this.turns.findIndex(t => t.turnNumber === this.currentTurn.turnNumber);
    if (existingIdx === -1) {
      // New turn - add it
      this.turns.push({ ...this.currentTurn });
    } else {
      // Existing turn - update with latest data
      this.turns[existingIdx] = { ...this.currentTurn };
    }

    // Reset audio buffer
    this.audioBuffer.chunks = [];
    this.audioBuffer.totalDurationMs = 0;
    this.audioBuffer.firstChunkTimestamp = null;

    // Reset pending transcripts
    this.pendingUserTranscript = '';
    this.pendingBotTranscript = '';

    this.state = TurnState.IDLE;
  }

  /**
   * Updates the user transcript for the appropriate turn
   * Accumulates if called multiple times per turn (word-by-word transcription)
   *
   * Logic: Transcripts from Gemini's inputTranscription arrive asynchronously.
   * They relate to what Gemini heard from the user (Umi) while generating
   * the current response. So we target the turn that's currently being
   * responded to (state = BOT_RESPONDING or WAITING_FOR_RESPONSE), or
   * if a new turn has started (state = USER_SPEAKING), we apply to the
   * most recently saved turn.
   *
   * @param {string} transcript - Transcript text
   */
  setUserTranscript(transcript) {
    if (!transcript) return;
    const trimmedText = transcript.trim();
    if (!trimmedText) return;

    // If we're buffering audio, accumulate to pending buffer
    // This will be applied when the turn is finalized
    if (this.audioBuffer.isBuffering || this.audioBuffer.debounceTimer) {
      if (this.pendingUserTranscript) {
        this.pendingUserTranscript += ' ' + trimmedText;
      } else {
        this.pendingUserTranscript = trimmedText;
      }
      // Also update currentTurn for immediate access
      if (this.currentTurn.userTranscript) {
        this.currentTurn.userTranscript += ' ' + trimmedText;
      } else {
        this.currentTurn.userTranscript = trimmedText;
      }
      this.currentTurn.userWordCount = this._countWords(this.currentTurn.userTranscript);
      return;
    }

    // Determine which turn should receive the transcript
    let targetTurn = null;

    if (this.state === TurnState.USER_SPEAKING) {
      // User is speaking for a NEW turn - transcripts arriving now are for
      // the PREVIOUS turn (the one Gemini just responded to)
      // Use the most recently saved turn
      if (this.turns.length > 0) {
        targetTurn = this.turns[this.turns.length - 1];
      } else {
        // No saved turns yet, but we're in USER_SPEAKING state
        // This means it's the first turn - use current turn
        targetTurn = this.currentTurn;
      }
    } else if (this.state === TurnState.IDLE && this.currentTurn.turnNumber === 0) {
      // Very first transcript, before any turn has started
      // Create turn 1 implicitly
      this.currentTurnNumber = 1;
      this.currentTurn.turnNumber = 1;
      this.currentTurn.questionStartTimestamp = Date.now();
      this.state = TurnState.USER_SPEAKING;
      targetTurn = this.currentTurn;
    } else {
      // We're waiting for response or bot is responding - use current turn
      targetTurn = this.currentTurn;
    }

    if (!targetTurn || targetTurn.turnNumber === 0) return;

    // Accumulate transcript
    if (targetTurn.userTranscript) {
      targetTurn.userTranscript += ' ' + trimmedText;
    } else {
      targetTurn.userTranscript = trimmedText;
    }
    targetTurn.userWordCount = this._countWords(targetTurn.userTranscript);

    // If we're accumulating to currentTurn, also update the saved version
    if (targetTurn === this.currentTurn && this.currentTurn.turnNumber > 0) {
      const savedTurn = this.turns.find(t => t.turnNumber === this.currentTurn.turnNumber);
      if (savedTurn && savedTurn !== targetTurn) {
        savedTurn.userTranscript = this.currentTurn.userTranscript;
        savedTurn.userWordCount = this.currentTurn.userWordCount;
      }
    }
  }

  /**
   * Updates the bot SPOKEN transcript for the current turn (actual audio words)
   * Accumulates if called multiple times per turn
   * @param {string} transcript - What the bot actually spoke
   */
  setBotTranscript(transcript) {
    if (!transcript) return;
    const trimmed = transcript.trim();
    if (!trimmed) return;

    // If we're buffering audio, accumulate to pending buffer
    if (this.audioBuffer.isBuffering || this.audioBuffer.debounceTimer) {
      if (this.pendingBotTranscript) {
        this.pendingBotTranscript += ' ' + trimmed;
      } else {
        this.pendingBotTranscript = trimmed;
      }
      // Also update currentTurn for immediate access
      if (this.currentTurn.botTranscript) {
        this.currentTurn.botTranscript += ' ' + trimmed;
      } else {
        this.currentTurn.botTranscript = trimmed;
      }
      this.currentTurn.botWordCount = this._countWords(this.currentTurn.botTranscript);
      return;
    }

    if (this.currentTurn) {
      if (this.currentTurn.botTranscript) {
        this.currentTurn.botTranscript += ' ' + trimmed;
      } else {
        this.currentTurn.botTranscript = trimmed;
      }
      this.currentTurn.botWordCount = this._countWords(this.currentTurn.botTranscript);

      // Also update saved turn if exists
      const savedTurn = this.turns.find(t => t.turnNumber === this.currentTurn.turnNumber);
      if (savedTurn) {
        savedTurn.botTranscript = this.currentTurn.botTranscript;
        savedTurn.botWordCount = this.currentTurn.botWordCount;
      }
    }
  }

  /**
   * Updates the bot THINKING transcript for the current turn (internal reasoning)
   * Accumulates if called multiple times per turn
   * @param {string} transcript - Bot's thinking/reasoning text
   */
  setBotThinkingTranscript(transcript) {
    if (this.currentTurn && transcript) {
      if (this.currentTurn.botThinkingTranscript) {
        this.currentTurn.botThinkingTranscript += ' ' + transcript;
      } else {
        this.currentTurn.botThinkingTranscript = transcript;
      }
    }
  }

  /**
   * Marks the current turn as having an interruption
   * @param {string} interruptionId - ID of the interruption
   */
  markInterruption(interruptionId) {
    if (this.currentTurn) {
      this.currentTurn.hadInterruption = true;
      this.currentTurn.interruptionId = interruptionId;
    }
  }

  /**
   * Gets the current state
   * @returns {TurnState}
   */
  getState() {
    return this.state;
  }

  /**
   * Gets the current turn number
   * @returns {number}
   */
  getCurrentTurnNumber() {
    return this.currentTurnNumber;
  }

  /**
   * Gets all completed turns
   * @returns {Object[]}
   */
  getTurns() {
    return [...this.turns];
  }

  /**
   * Gets aggregate timing statistics
   * @returns {Object}
   */
  getTimingStats() {
    return {
      questionTime: computeStatistics(this.questionTimes),
      responseTimeTTFB: computeStatistics(this.responseTimesTTFB),
      responseTimePlayback: computeStatistics(this.responseTimesPlayback),
      answerDuration: computeStatistics(this.answerDurations),
      turnGap: computeStatistics(this.turnGaps),
      totalTurnTime: computeStatistics(this.totalTurnTimes),
      firstResponseTimeTTFB: this.firstResponseTTFB,
      firstResponseTimePlayback: this.firstResponsePlayback
    };
  }

  /**
   * Counts words in a string
   * @private
   */
  _countWords(text) {
    if (!text) return 0;
    return text.trim().split(/\s+/).filter(w => w.length > 0).length;
  }

  /**
   * Resets the tracker
   */
  reset() {
    // Clear any pending debounce timer
    if (this.audioBuffer.debounceTimer) {
      clearTimeout(this.audioBuffer.debounceTimer);
    }

    this.state = TurnState.IDLE;
    this.currentTurnNumber = 0;
    this.currentTurn = this._createEmptyTurn();
    this.turns = [];
    this.questionTimes = [];
    this.responseTimesTTFB = [];
    this.responseTimesPlayback = [];
    this.answerDurations = [];
    this.turnGaps = [];
    this.totalTurnTimes = [];
    this.firstResponseTTFB = null;
    this.firstResponsePlayback = null;
    this.lastTurnEndTime = null;
    this.transcriptTargetTurnNumber = 0;

    // Reset audio buffer
    this.audioBuffer = {
      isBuffering: false,
      chunks: [],
      totalDurationMs: 0,
      firstChunkTimestamp: null,
      debounceTimer: null
    };

    // Reset pending transcripts
    this.pendingUserTranscript = '';
    this.pendingBotTranscript = '';
  }
}

module.exports = {
  TimingTracker,
  TurnState
};
