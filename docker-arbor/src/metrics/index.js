'use strict';

/**
 * Interview Metrics Module
 *
 * Exports all metrics-related functionality for easy importing.
 *
 * @module metrics
 *
 * @example
 * const { createSafeMetrics, InterviewMetrics } = require('./metrics');
 *
 * // Create a safe metrics instance (recommended)
 * const metrics = createSafeMetrics({ MIN_TURN_COUNT: 5 }, logger);
 *
 * // Or create directly
 * const metrics = new InterviewMetrics(config, logger);
 *
 * // Use in your code
 * metrics.onSessionStart('session_123', { interviewUrl: '...' });
 * metrics.onUserSpeechStart(Date.now());
 * // ... more events
 * const report = await metrics.saveReport('./reports');
 */

// Main orchestrator
const {
  InterviewMetrics,
  createSafeMetrics,
  DEFAULT_CONFIG,
  CompletionStatus,
  TurnState,
  InterruptionType
} = require('./interview-metrics');

// Sub-modules (for advanced usage)
const { CompletionDetector, FAREWELL_PHRASES } = require('./completion-detector');
const { TimingTracker } = require('./timing-tracker');
const { InterruptionDetector, State: InterruptionState } = require('./interruption-detector');
const { ReportGenerator } = require('./report-generator');
const statistics = require('./statistics');

module.exports = {
  // Main exports (most commonly used)
  InterviewMetrics,
  createSafeMetrics,

  // Configuration
  DEFAULT_CONFIG,

  // Enums
  CompletionStatus,
  TurnState,
  InterruptionType,
  InterruptionState,

  // Sub-modules (for advanced/testing use)
  CompletionDetector,
  TimingTracker,
  InterruptionDetector,
  ReportGenerator,

  // Constants
  FAREWELL_PHRASES,

  // Utilities
  statistics
};
