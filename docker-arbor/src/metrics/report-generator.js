'use strict';

/**
 * Report Generator Module
 *
 * Formats and saves interview metrics reports as JSON files
 * and prints human-readable console summaries.
 *
 * @module metrics/report-generator
 */

const fs = require('fs');
const path = require('path');
const { formatDuration } = require('./statistics');

/**
 * Report Generator class
 * Handles report formatting and output
 */
class ReportGenerator {
  /**
   * Creates a new ReportGenerator
   * @param {Object} config - Configuration options
   */
  constructor(config = {}) {
    this.config = config;
  }

  /**
   * Saves the report to a JSON file
   *
   * @param {Object} report - The complete metrics report
   * @param {string} directory - Directory to save to
   * @returns {Promise<string>} Path to saved file
   */
  async saveReport(report, directory = './reports') {
    // Ensure directory exists
    if (!fs.existsSync(directory)) {
      fs.mkdirSync(directory, { recursive: true });
    }

    // Generate filename
    const sessionId = report.session?.sessionId || 'unknown';
    const timestamp = Date.now();
    const filename = `interview-report-${sessionId}-${timestamp}.json`;
    const filePath = path.join(directory, filename);

    // Write file
    const jsonContent = JSON.stringify(report, null, 2);
    fs.writeFileSync(filePath, jsonContent, 'utf8');

    console.log(`[Metrics] Report saved to: ${filePath}`);
    return filePath;
  }

  /**
   * Prints a human-readable summary to console
   *
   * @param {Object} report - The complete metrics report
   */
  printConsoleSummary(report) {
    const lines = [];
    const separator = '═'.repeat(65);
    const thinSeparator = '─'.repeat(65);

    lines.push('');
    lines.push(separator);
    lines.push('                    INTERVIEW METRICS REPORT');
    lines.push(separator);
    lines.push('');

    // Session info
    lines.push(`Session ID:     ${report.session?.sessionId || 'N/A'}`);
    lines.push(`Duration:       ${formatDuration((report.session?.durationSeconds || 0) * 1000)}`);

    // Completion status with emoji
    const status = report.completion?.status || 'UNKNOWN';
    const statusEmoji = this._getStatusEmoji(status);
    lines.push(`Status:         ${statusEmoji} ${status}`);

    if (report.completion?.reason) {
      lines.push(`Reason:         ${report.completion.reason}`);
    }

    lines.push('');
    lines.push('TIMING SUMMARY');
    lines.push(thinSeparator);

    // Timing metrics
    const timing = report.timing || {};

    if (timing.firstResponseTimeTTFB !== null && timing.firstResponseTimeTTFB !== undefined) {
      lines.push(`First Response TTFB:     ${timing.firstResponseTimeTTFB} ms`);
    }

    if (timing.responseTimeTTFB?.mean) {
      const ttfb = timing.responseTimeTTFB;
      lines.push(`Average Response TTFB:   ${ttfb.mean} ms (σ=${ttfb.stdDev}ms)`);
    }

    if (timing.responseTimePlayback?.mean) {
      const playback = timing.responseTimePlayback;
      lines.push(`Average Playback Delay:  ${playback.mean} ms (σ=${playback.stdDev}ms)`);
    }

    if (timing.responseTimeTTFB?.min !== undefined && timing.responseTimeTTFB?.max !== undefined) {
      lines.push(`Response Time Range:     ${timing.responseTimeTTFB.min}ms - ${timing.responseTimeTTFB.max}ms`);
    }

    lines.push('');
    lines.push('TURN ANALYSIS');
    lines.push(thinSeparator);

    lines.push(`Total Turns:             ${report.completion?.totalTurns || 0}`);

    if (timing.questionTime?.mean) {
      lines.push(`Avg Question Duration:   ${(timing.questionTime.mean / 1000).toFixed(1)} seconds`);
    }

    if (timing.answerDuration?.mean) {
      lines.push(`Avg Answer Duration:     ${(timing.answerDuration.mean / 1000).toFixed(1)} seconds`);
    }

    if (timing.turnGap?.mean) {
      lines.push(`Avg Turn Gap:            ${(timing.turnGap.mean / 1000).toFixed(1)} seconds`);
    }

    // Interruptions
    const interruptions = report.interruptions || {};
    lines.push('');
    lines.push('INTERRUPTIONS');
    lines.push(thinSeparator);

    lines.push(`Total Interruptions:     ${interruptions.totalCount || 0}`);
    if (interruptions.totalCount > 0) {
      lines.push(`User Interrupted Bot:    ${interruptions.userInterruptedBotCount || 0}`);
      lines.push(`Bot Interrupted User:    ${interruptions.botInterruptedUserCount || 0}`);
      if (interruptions.averageOverlapDurationMs) {
        lines.push(`Avg Overlap Duration:    ${interruptions.averageOverlapDurationMs} ms`);
      }
    }

    // Errors
    if (report.errors && report.errors.length > 0) {
      lines.push('');
      lines.push('ERRORS');
      lines.push(thinSeparator);
      lines.push(`Total Errors:            ${report.errors.length}`);

      const fatalErrors = report.errors.filter(e => e.fatal);
      if (fatalErrors.length > 0) {
        lines.push(`Fatal Errors:            ${fatalErrors.length}`);
      }
    }

    lines.push('');
    lines.push(separator);
    lines.push('');

    // Print all lines
    console.log(lines.join('\n'));
  }

  /**
   * Gets an emoji for the completion status
   * @private
   */
  _getStatusEmoji(status) {
    const emojis = {
      'COMPLETED': '✅',
      'IN_PROGRESS': '⏳',
      'INCOMPLETE_CONNECTION_FAILED': '❌',
      'INCOMPLETE_TIMEOUT': '⏰',
      'INCOMPLETE_BROWSER_CRASH': '💥',
      'INCOMPLETE_USER_ENDED': '🛑',
      'INCOMPLETE_ERROR': '❌',
      'INCOMPLETE_INSUFFICIENT_TURNS': '⚠️',
      'INCOMPLETE_TOO_SHORT': '⚠️',
      'UNKNOWN': '❓'
    };
    return emojis[status] || '❓';
  }

  /**
   * Formats a detailed turn-by-turn breakdown
   *
   * @param {Object} report - The complete metrics report
   * @returns {string} Formatted turn breakdown
   */
  formatTurnBreakdown(report) {
    const lines = [];
    const turns = report.turns || [];

    if (turns.length === 0) {
      return 'No turns recorded.';
    }

    lines.push('TURN-BY-TURN BREAKDOWN');
    lines.push('─'.repeat(80));
    lines.push('');

    for (const turn of turns) {
      lines.push(`Turn ${turn.turnNumber}:`);
      lines.push(`  User: "${this._truncate(turn.userTranscript, 60)}" (${turn.userWordCount} words)`);
      lines.push(`  Bot:  "${this._truncate(turn.botTranscript, 60)}" (${turn.botWordCount} words)`);
      lines.push(`  Timing: Question ${turn.questionDurationMs}ms | TTFB ${turn.ttfbMs}ms | Answer ${turn.answerDurationMs}ms`);

      if (turn.hadInterruption) {
        lines.push(`  ⚠️ Interruption detected (${turn.interruptionId})`);
      }

      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * Generates a human-readable conversation transcript
   * with clear Interviewer/Interviewee labels
   *
   * @param {Object} report - The complete metrics report
   * @returns {string} Formatted conversation transcript
   */
  formatConversationTranscript(report) {
    const lines = [];
    const turns = report.turns || [];

    if (turns.length === 0) {
      return 'No conversation recorded.';
    }

    lines.push('');
    lines.push('═'.repeat(70));
    lines.push('                     INTERVIEW TRANSCRIPT');
    lines.push('═'.repeat(70));
    lines.push('');

    for (const turn of turns) {
      // Skip turns with no content
      if (!turn.userTranscript && !turn.botTranscript) {
        continue;
      }

      lines.push(`─── Turn ${turn.turnNumber} ───`);
      lines.push('');

      // Interviewer (Umi) question
      if (turn.userTranscript) {
        const questionDuration = turn.questionDurationMs
          ? ` (${(turn.questionDurationMs / 1000).toFixed(1)}s)`
          : '';
        lines.push(`🎤 INTERVIEWER (Umi)${questionDuration}:`);
        lines.push(`   "${turn.userTranscript}"`);
        lines.push('');
      }

      // Interviewee (Bot) response
      if (turn.botTranscript) {
        const answerDuration = turn.answerDurationMs
          ? ` (${(turn.answerDurationMs / 1000).toFixed(1)}s)`
          : '';
        const ttfb = turn.ttfbMs !== null ? ` [TTFB: ${turn.ttfbMs}ms]` : '';
        lines.push(`🤖 INTERVIEWEE (Bot)${answerDuration}${ttfb}:`);
        lines.push(`   "${turn.botTranscript}"`);
        lines.push('');
      }

      if (turn.hadInterruption) {
        lines.push(`   ⚠️ Interruption occurred during this turn`);
        lines.push('');
      }
    }

    lines.push('═'.repeat(70));
    lines.push('                      END OF TRANSCRIPT');
    lines.push('═'.repeat(70));
    lines.push('');

    return lines.join('\n');
  }

  /**
   * Truncates a string with ellipsis
   * @private
   */
  _truncate(str, maxLength) {
    if (!str) return '(empty)';
    if (str.length <= maxLength) return str;
    return str.slice(0, maxLength - 3) + '...';
  }

  /**
   * Generates a markdown report
   *
   * @param {Object} report - The complete metrics report
   * @returns {string} Markdown formatted report
   */
  generateMarkdown(report) {
    const lines = [];

    lines.push('# Interview Metrics Report');
    lines.push('');
    lines.push(`**Generated:** ${report.generatedAt}`);
    lines.push(`**Session ID:** ${report.session?.sessionId || 'N/A'}`);
    lines.push('');

    // Session Summary
    lines.push('## Session Summary');
    lines.push('');
    lines.push(`| Metric | Value |`);
    lines.push(`|--------|-------|`);
    lines.push(`| Duration | ${formatDuration((report.session?.durationSeconds || 0) * 1000)} |`);
    lines.push(`| Status | ${report.completion?.status || 'UNKNOWN'} |`);
    lines.push(`| Total Turns | ${report.completion?.totalTurns || 0} |`);
    lines.push(`| Reconnect Attempts | ${report.session?.reconnectAttempts || 0} |`);
    lines.push('');

    // Completion Status
    lines.push('## Completion Status');
    lines.push('');
    lines.push(`**Status:** ${report.completion?.status}`);
    lines.push(`**Confidence:** ${((report.completion?.confidence || 0) * 100).toFixed(0)}%`);
    lines.push(`**Reason:** ${report.completion?.reason || 'N/A'}`);

    if (report.completion?.farewellPhrasesDetected?.length > 0) {
      lines.push('');
      lines.push('**Farewell phrases detected:**');
      for (const phrase of report.completion.farewellPhrasesDetected) {
        lines.push(`- "${phrase}"`);
      }
    }
    lines.push('');

    // Timing Statistics
    lines.push('## Timing Statistics');
    lines.push('');

    const timing = report.timing || {};
    lines.push('| Metric | Mean | Min | Max | P90 | P99 |');
    lines.push('|--------|------|-----|-----|-----|-----|');

    if (timing.responseTimeTTFB?.count > 0) {
      const t = timing.responseTimeTTFB;
      lines.push(`| Response TTFB | ${t.mean}ms | ${t.min}ms | ${t.max}ms | ${t.p90}ms | ${t.p99}ms |`);
    }

    if (timing.responseTimePlayback?.count > 0) {
      const t = timing.responseTimePlayback;
      lines.push(`| Playback Latency | ${t.mean}ms | ${t.min}ms | ${t.max}ms | ${t.p90}ms | ${t.p99}ms |`);
    }

    if (timing.questionTime?.count > 0) {
      const t = timing.questionTime;
      lines.push(`| Question Duration | ${t.mean}ms | ${t.min}ms | ${t.max}ms | ${t.p90}ms | ${t.p99}ms |`);
    }

    if (timing.answerDuration?.count > 0) {
      const t = timing.answerDuration;
      lines.push(`| Answer Duration | ${t.mean}ms | ${t.min}ms | ${t.max}ms | ${t.p90}ms | ${t.p99}ms |`);
    }

    lines.push('');

    // Interruptions
    lines.push('## Interruptions');
    lines.push('');

    const interruptions = report.interruptions || {};
    lines.push(`**Total:** ${interruptions.totalCount || 0}`);

    if (interruptions.totalCount > 0) {
      lines.push(`- User interrupted bot: ${interruptions.userInterruptedBotCount || 0}`);
      lines.push(`- Bot interrupted user: ${interruptions.botInterruptedUserCount || 0}`);
      lines.push(`- Average overlap: ${interruptions.averageOverlapDurationMs || 0}ms`);
    }
    lines.push('');

    // Errors
    if (report.errors && report.errors.length > 0) {
      lines.push('## Errors');
      lines.push('');
      for (const error of report.errors) {
        lines.push(`- **${error.event}**: ${error.message}${error.fatal ? ' (FATAL)' : ''}`);
      }
      lines.push('');
    }

    return lines.join('\n');
  }
}

module.exports = {
  ReportGenerator
};
