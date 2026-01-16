'use strict';

/**
 * Statistics Module
 *
 * Pure functions for computing statistical metrics on timing data.
 * All functions handle edge cases (empty arrays, single values, etc.)
 *
 * @module metrics/statistics
 */

/**
 * Computes the sum of an array of numbers
 * @param {number[]} values - Array of numeric values
 * @returns {number} Sum of all values
 */
function sum(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  return values.reduce((acc, val) => acc + val, 0);
}

/**
 * Computes the mean (average) of an array of numbers
 * @param {number[]} values - Array of numeric values
 * @returns {number} Mean value, or 0 if empty
 */
function mean(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  return sum(values) / values.length;
}

/**
 * Computes the minimum value in an array
 * @param {number[]} values - Array of numeric values
 * @returns {number} Minimum value, or 0 if empty
 */
function min(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  return Math.min(...values);
}

/**
 * Computes the maximum value in an array
 * @param {number[]} values - Array of numeric values
 * @returns {number} Maximum value, or 0 if empty
 */
function max(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  return Math.max(...values);
}

/**
 * Computes the variance of an array of numbers
 * @param {number[]} values - Array of numeric values
 * @returns {number} Variance, or 0 if fewer than 2 values
 */
function variance(values) {
  if (!Array.isArray(values) || values.length < 2) return 0;
  const avg = mean(values);
  const squaredDiffs = values.map(val => Math.pow(val - avg, 2));
  return sum(squaredDiffs) / values.length;
}

/**
 * Computes the standard deviation of an array of numbers
 * @param {number[]} values - Array of numeric values
 * @returns {number} Standard deviation, or 0 if fewer than 2 values
 */
function stdDev(values) {
  return Math.sqrt(variance(values));
}

/**
 * Computes a percentile value from an array
 * Uses linear interpolation between closest ranks
 *
 * @param {number[]} values - Array of numeric values
 * @param {number} percentile - Percentile to compute (0-100)
 * @returns {number} Percentile value, or 0 if empty
 */
function percentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  if (values.length === 1) return values[0];

  // Sort values ascending
  const sorted = [...values].sort((a, b) => a - b);

  // Calculate the index
  const index = (percentile / 100) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);

  if (lower === upper) {
    return sorted[lower];
  }

  // Linear interpolation
  const fraction = index - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * fraction;
}

/**
 * Computes the median (50th percentile) of an array
 * @param {number[]} values - Array of numeric values
 * @returns {number} Median value, or 0 if empty
 */
function median(values) {
  return percentile(values, 50);
}

/**
 * Computes comprehensive statistics for an array of timing values
 *
 * @param {number[]} values - Array of timing values in milliseconds
 * @returns {Object} Statistics object with count, min, max, mean, stdDev, p50, p90, p99
 */
function computeStatistics(values) {
  // Filter out invalid values (negative, NaN, null, undefined)
  const validValues = (values || []).filter(v =>
    typeof v === 'number' && !isNaN(v) && v >= 0
  );

  if (validValues.length === 0) {
    return {
      count: 0,
      min: 0,
      max: 0,
      mean: 0,
      stdDev: 0,
      p50: 0,
      p90: 0,
      p99: 0,
      values: []
    };
  }

  return {
    count: validValues.length,
    min: Math.round(min(validValues)),
    max: Math.round(max(validValues)),
    mean: Math.round(mean(validValues)),
    stdDev: Math.round(stdDev(validValues)),
    p50: Math.round(percentile(validValues, 50)),
    p90: Math.round(percentile(validValues, 90)),
    p99: Math.round(percentile(validValues, 99)),
    values: validValues // Keep raw values for debugging
  };
}

/**
 * Clamps a value to be non-negative
 * Used for duration calculations that might go negative due to timing issues
 *
 * @param {number} value - Value to clamp
 * @returns {number} Non-negative value
 */
function clampNonNegative(value) {
  if (typeof value !== 'number' || isNaN(value)) return 0;
  return Math.max(0, value);
}

/**
 * Formats milliseconds into a human-readable duration string
 *
 * @param {number} ms - Duration in milliseconds
 * @returns {string} Formatted string (e.g., "2.5 seconds", "1 minute 30 seconds")
 */
function formatDuration(ms) {
  if (typeof ms !== 'number' || isNaN(ms) || ms < 0) return '0 ms';

  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }

  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)} seconds`;
  }

  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.round(seconds % 60);

  if (minutes < 60) {
    if (remainingSeconds === 0) {
      return `${minutes} minute${minutes !== 1 ? 's' : ''}`;
    }
    return `${minutes} minute${minutes !== 1 ? 's' : ''} ${remainingSeconds} second${remainingSeconds !== 1 ? 's' : ''}`;
  }

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours} hour${hours !== 1 ? 's' : ''} ${remainingMinutes} minute${remainingMinutes !== 1 ? 's' : ''}`;
}

module.exports = {
  sum,
  mean,
  min,
  max,
  variance,
  stdDev,
  percentile,
  median,
  computeStatistics,
  clampNonNegative,
  formatDuration
};
