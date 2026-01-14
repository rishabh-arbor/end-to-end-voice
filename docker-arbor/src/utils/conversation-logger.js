/**
 * Conversation Logger
 *
 * Logs conversation flow in a structured format:
 * [UMI] - Interviewer's questions (from STT)
 * [STT] - Speech-to-Text events
 * [LLM] - Language model generation events
 * [TTS] - Text-to-Speech events
 * [BOT] - Bot responses and state changes
 */

const fs = require('fs').promises;
const path = require('path');

class ConversationLogger {
  constructor(logDir = './logs') {
    this.logDir = logDir;
    this.sessionId = null;
    this.logFilePath = null;
    this.startTime = null;
    this.buffer = [];
  }

  /**
   * Start a new logging session
   */
  async startSession() {
    this.startTime = new Date();
    this.sessionId = this.startTime.toISOString().replace(/[:.]/g, '-');
    this.logFilePath = path.join(this.logDir, `conversation-${this.sessionId}.log`);

    // Ensure log directory exists
    await fs.mkdir(this.logDir, { recursive: true });

    // Write header
    await this.writeHeader();

    console.log(`[ConversationLogger] Session started: ${this.sessionId}`);
    console.log(`[ConversationLogger] Log file: ${this.logFilePath}`);
  }

  /**
   * Write session header
   */
  async writeHeader() {
    const header = [
      '=' .repeat(80),
      `INTERVIEW SESSION LOG`,
      `Session ID: ${this.sessionId}`,
      `Started: ${this.startTime.toLocaleString()}`,
      '='.repeat(80),
      '',
      'Format:',
      '  [UMI] - Interviewer questions/statements',
      '  [STT] - Speech-to-Text transcription events',
      '  [LLM] - Language model processing events',
      '  [TTS] - Text-to-Speech generation events',
      '  [BOT] - Bot state changes and responses',
      '',
      '='.repeat(80),
      ''
    ].join('\n');

    await fs.appendFile(this.logFilePath, header);
  }

  /**
   * Get formatted timestamp
   */
  getTimestamp() {
    const now = new Date();
    const elapsed = this.startTime ? Math.floor((now - this.startTime) / 1000) : 0;
    const minutes = Math.floor(elapsed / 60);
    const seconds = elapsed % 60;
    return `[${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}]`;
  }

  /**
   * Log UMI (interviewer) message
   */
  async logUmi(message, isComplete = false) {
    const timestamp = this.getTimestamp();
    const prefix = isComplete ? '[UMI] ✓' : '[UMI]  ';
    const line = `${timestamp} ${prefix} ${message}\n`;
    await this.writeLine(line);
  }

  /**
   * Log STT (Speech-to-Text) event
   */
  async logSTT(event, details = '') {
    const timestamp = this.getTimestamp();
    const line = `${timestamp} [STT]   ${event}${details ? ': ' + details : ''}\n`;
    await this.writeLine(line);
  }

  /**
   * Log LLM (Language Model) event
   */
  async logLLM(event, details = '') {
    const timestamp = this.getTimestamp();
    const line = `${timestamp} [LLM]   ${event}${details ? ': ' + details : ''}\n`;
    await this.writeLine(line);
  }

  /**
   * Log TTS (Text-to-Speech) event
   */
  async logTTS(event, details = '') {
    const timestamp = this.getTimestamp();
    const line = `${timestamp} [TTS]   ${event}${details ? ': ' + details : ''}\n`;
    await this.writeLine(line);
  }

  /**
   * Log BOT event
   */
  async logBot(event, details = '') {
    const timestamp = this.getTimestamp();
    const line = `${timestamp} [BOT]   ${event}${details ? ': ' + details : ''}\n`;
    await this.writeLine(line);
  }

  /**
   * Write a line to the log file
   */
  async writeLine(line) {
    if (!this.logFilePath) {
      console.error('[ConversationLogger] No active session');
      return;
    }

    try {
      await fs.appendFile(this.logFilePath, line);
    } catch (err) {
      console.error('[ConversationLogger] Write error:', err.message);
    }
  }

  /**
   * Write a separator line
   */
  async writeSeparator(label = '') {
    const line = label
      ? `\n${'─'.repeat(40)} ${label} ${'─'.repeat(40)}\n\n`
      : `\n${'─'.repeat(80)}\n\n`;
    await this.writeLine(line);
  }

  /**
   * End the logging session
   */
  async endSession() {
    if (!this.logFilePath) return;

    const endTime = new Date();
    const duration = Math.floor((endTime - this.startTime) / 1000);
    const minutes = Math.floor(duration / 60);
    const seconds = duration % 60;

    const footer = [
      '',
      '='.repeat(80),
      `SESSION ENDED`,
      `Ended: ${endTime.toLocaleString()}`,
      `Duration: ${minutes}m ${seconds}s`,
      '='.repeat(80)
    ].join('\n');

    await fs.appendFile(this.logFilePath, footer);
    console.log(`[ConversationLogger] Session ended: ${this.sessionId}`);
    console.log(`[ConversationLogger] Duration: ${minutes}m ${seconds}s`);
  }
}

module.exports = ConversationLogger;