/**
 * Gemini Live API Session Handler using @google/genai SDK
 *
 * This module provides audio-to-audio conversation capabilities using
 * Google's official Gen AI SDK. It handles:
 * - Bidirectional audio streaming (input/output)
 * - Session management
 * - Easy model swapping
 *
 * Architecture: Single WebSocket connection managed by SDK (not raw WebSocket)
 */

const { GoogleGenAI, Modality } = require('@google/genai');

/**
 * Configuration for Gemini Live API model
 * To change models in the future, just update this constant
 */
const GEMINI_LIVE_MODEL = 'gemini-2.5-flash-native-audio-preview-12-2025';

class GeminiLiveSession {
  constructor(options = {}) {
    this.apiKey = options.apiKey;
    this.logger = options.logger || console;
    this.onAudioReceived = options.onAudioReceived || (() => {});
    this.onTranscriptReceived = options.onTranscriptReceived || (() => {});
    this.onError = options.onError || (() => {});

    // Metrics callbacks (optional)
    this.metricsCollector = options.metricsCollector || null;
    this.sessionId = options.sessionId || `gemini_${Date.now()}`;

    this.client = null;
    this.session = null;
    this.isConnected = false;
    this.isReady = false;

    // Audio buffering for streaming responses
    this.audioBuffer = [];
    this.bufferTimer = null;
    this.BUFFER_DELAY_MS = 100; // Wait 100ms after last chunk before flushing

    // System instruction for the AI assistant
    this.systemInstruction = options.systemInstruction ||
      'You are a helpful AI assistant conducting a voice interview. Be conversational, friendly, and professional.';
  }

  /**
   * Connect to Gemini Live API and establish session
   */
  async connect() {
    try {
      this.logger.info('[GeminiLive] Connecting to Gemini Live API...');

      // Initialize Google Gen AI client
      this.client = new GoogleGenAI({ apiKey: this.apiKey });

      // Session configuration
      const config = {
        responseModalities: [Modality.AUDIO],  // Audio output only
        systemInstruction: this.systemInstruction,
        // Enable input audio transcription (what Gemini heard from user)
        inputAudioTranscription: {},
        // Enable output audio transcription (what Gemini actually speaks)
        outputAudioTranscription: {},
        // Optional: Add speech config for voice customization
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: 'Puck'  // Can be changed to any available voice
            }
          }
        }
      };

      // Create a promise that resolves when session is ready
      const readyPromise = new Promise((resolve) => {
        this._onReadyCallback = resolve;
      });

      // Connect to Live API
      this.session = await this.client.live.connect({
        model: GEMINI_LIVE_MODEL,
        config: config,
        callbacks: {
          onopen: () => this._handleOpen(),
          onmessage: (message) => this._handleMessage(message),
          onerror: (error) => this._handleError(error),
          onclose: (event) => this._handleClose(event),
        },
      });

      this.isConnected = true;
      this.logger.info('[GeminiLive] ✓ Connected to Gemini Live API');

      // Wait for session to be fully ready (onopen + setupComplete)
      await readyPromise;
      this.logger.info('[GeminiLive] ✓ Session fully ready');

    } catch (error) {
      this.logger.error('[GeminiLive] Connection error:', error.message);
      this.onError(error);
      throw error;
    }
  }

  /**
   * Send audio chunk to Gemini
   * @param {Buffer|string} audioData - PCM audio data (base64 or Buffer)
   * @param {number} sampleRate - Sample rate (default: 16000)
   */
  async sendAudio(audioData, sampleRate = 16000) {
    if (!this.isReady || !this.session) {
      this.logger.warn('[GeminiLive] Session not ready, cannot send audio');
      return;
    }

    try {
      // Convert Buffer to base64 if needed
      const base64Audio = Buffer.isBuffer(audioData)
        ? audioData.toString('base64')
        : audioData;

      // Send audio to Gemini Live API
      await this.session.sendRealtimeInput({
        audio: {
          data: base64Audio,
          mimeType: `audio/pcm;rate=${sampleRate}`
        }
      });

      // Log every 10th chunk to avoid spam
      if (!this._audioChunkCount) this._audioChunkCount = 0;
      this._audioChunkCount++;
      if (this._audioChunkCount % 10 === 0) {
        this.logger.info(`[GeminiLive] Sent ${this._audioChunkCount} audio chunks (${sampleRate}Hz)`);
      }

    } catch (error) {
      this.logger.error('[GeminiLive] Error sending audio:', error.message);
      this.onError(error);
    }
  }

  /**
   * Send text message to Gemini (optional, for text-based interaction)
   * @param {string} text - Text message to send
   */
  async sendText(text) {
    if (!this.isReady || !this.session) {
      this.logger.warn('[GeminiLive] Session not ready, cannot send text');
      return;
    }

    try {
      await this.session.sendRealtimeInput({
        text: text
      });

      this.logger.debug('[GeminiLive] Sent text:', text.substring(0, 50));

    } catch (error) {
      this.logger.error('[GeminiLive] Error sending text:', error.message);
      this.onError(error);
    }
  }

  /**
   * Signal that realtime input is complete (turn complete)
   * This tells Gemini to process the accumulated audio and generate a response
   */
  async sendRealtimeInputComplete() {
    if (!this.isReady || !this.session) {
      this.logger.warn('[GeminiLive] Session not ready, cannot send input complete');
      return;
    }

    try {
      // Log how many chunks have been sent
      this.logger.info(`[GeminiLive] Signaling turn complete after ${this._audioChunkCount || 0} audio chunks`);

      // Per Google documentation, use activityEnd to signal that user input is complete
      // This prompts the model to respond
      // Reference: https://ai.google.dev/gemini-api/docs/live-guide
      await this.session.sendRealtimeInput({
        activityEnd: {}
      });
      this.logger.info('[GeminiLive] Sent activityEnd via sendRealtimeInput');

    } catch (error) {
      this.logger.error('[GeminiLive] Error sending input complete:', error.message);
      this.logger.error('[GeminiLive] Error details:', error);

      // Try alternative methods if activityEnd fails
      try {
        this.logger.info('[GeminiLive] Trying audioStreamEnd as fallback...');
        await this.session.sendRealtimeInput({
          audioStreamEnd: true
        });
        this.logger.info('[GeminiLive] Sent audioStreamEnd via sendRealtimeInput');
      } catch (fallbackError) {
        this.logger.error('[GeminiLive] Fallback also failed:', fallbackError.message);
        this.onError(error);
      }
    }
  }

  /**
   * Close the Live API session
   */
  async close() {
    if (this.session) {
      try {
        this.session.close();
        this.logger.info('[GeminiLive] Session closed');
      } catch (error) {
        this.logger.error('[GeminiLive] Error closing session:', error.message);
      }
    }

    this.isConnected = false;
    this.isReady = false;
    this.session = null;
  }

  /**
   * Internal: Handle session opened
   */
  _handleOpen() {
    this.isReady = true;
    this.logger.info('[GeminiLive] Session ready');

    // Notify that session is ready (for connect() to resolve)
    if (this._onReadyCallback) {
      this._onReadyCallback();
      this._onReadyCallback = null;
    }
  }

  /**
   * Internal: Handle incoming messages from Gemini
   */
  _handleMessage(message) {
    try {
      // Log all incoming messages for debugging
      const msgKeys = Object.keys(message || {});
      this.logger.info(`[GeminiLive] Received message with keys: ${msgKeys.join(', ')}`);

      // Handle setup complete
      if (message.setupComplete) {
        this.isReady = true;
        this.logger.info('[GeminiLive] Setup complete, ready to process audio');

        // Notify metrics collector that session is ready
        if (this.metricsCollector) {
          this.metricsCollector.onSessionStart(this.sessionId, {
            geminiModel: GEMINI_LIVE_MODEL
          });
        }
        return;
      }

      // Handle input transcription (what Gemini heard from user/Umi)
      if (message.serverContent?.inputTranscription) {
        const userText = message.serverContent.inputTranscription.text ||
                        message.serverContent.inputTranscription.transcript || '';
        if (userText) {
          this.logger.info('[GeminiLive] Input transcript:', userText.substring(0, 80));
          if (this.metricsCollector) {
            this.metricsCollector.onUserTranscript(userText);
          }
        }
      }

      // Handle output transcription (what Gemini actually SPOKE - the real bot words)
      if (message.serverContent?.outputTranscription) {
        const botSpokenText = message.serverContent.outputTranscription.text ||
                             message.serverContent.outputTranscription.transcript || '';
        if (botSpokenText) {
          this.logger.info('[GeminiLive] Output transcript (spoken):', botSpokenText.substring(0, 80));
          if (this.metricsCollector) {
            this.metricsCollector.onBotSpokenTranscript(botSpokenText);
          }
        }
      }

      // Handle server content (responses)
      if (message.serverContent && message.serverContent.modelTurn) {
        this.logger.info('[GeminiLive] Received modelTurn response!');
        const parts = message.serverContent.modelTurn.parts || [];

        for (const part of parts) {
          // Handle audio response - buffer chunks instead of playing immediately
          if (part.inlineData && part.inlineData.mimeType && part.inlineData.mimeType.startsWith('audio/')) {
            const audioData = part.inlineData.data;  // Base64 encoded PCM audio

            // Notify metrics of first audio received (TTFB)
            if (this.audioBuffer.length === 0 && this.metricsCollector) {
              this.metricsCollector.onFirstAudioReceived(Date.now());
            }

            // Add to buffer
            this.audioBuffer.push(audioData);

            // Reset timer - wait for more chunks
            if (this.bufferTimer) {
              clearTimeout(this.bufferTimer);
            }

            // Flush buffer after delay (no more chunks received)
            this.bufferTimer = setTimeout(() => {
              this._flushAudioBuffer();
            }, this.BUFFER_DELAY_MS);
          }

          // Handle text response (if available)
          if (part.text) {
            this.logger.debug('[GeminiLive] Received text:', part.text.substring(0, 50));
            this.onTranscriptReceived(part.text);

            // Notify metrics of bot transcript
            if (this.metricsCollector) {
              this.metricsCollector.onBotTranscript(part.text);
            }
          }
        }
      }

      // Handle turn complete - flush any remaining audio
      if (message.serverContent && message.serverContent.turnComplete) {
        this.logger.debug('[GeminiLive] Turn complete');
        if (this.bufferTimer) {
          clearTimeout(this.bufferTimer);
        }
        this._flushAudioBuffer();
      }

    } catch (error) {
      this.logger.error('[GeminiLive] Error handling message:', error.message);
      this.onError(error);
    }
  }

  /**
   * Flush buffered audio chunks
   */
  _flushAudioBuffer() {
    if (this.audioBuffer.length === 0) return;

    this.logger.info(`[GeminiLive] Flushing ${this.audioBuffer.length} audio chunks - sending to playback`);

    // Concatenate all buffered base64 chunks
    const combinedAudio = this.audioBuffer.join('');
    this.audioBuffer = [];

    // Send combined audio to callback
    this.onAudioReceived(combinedAudio, 24000);
    this.logger.info('[GeminiLive] Audio sent to onAudioReceived callback');
  }

  /**
   * Internal: Handle errors
   */
  _handleError(error) {
    this.logger.error('[GeminiLive] WebSocket error:', error.message || error);
    this.onError(error);

    // Notify metrics of error
    if (this.metricsCollector) {
      this.metricsCollector.onError(error, 'websocket');
    }
  }

  /**
   * Internal: Handle session closed
   */
  _handleClose(event) {
    this.logger.info(`[GeminiLive] Session closed: ${event.code} ${event.reason || ''}`);
    this.isConnected = false;
    this.isReady = false;

    // Notify metrics of connection close
    if (this.metricsCollector) {
      this.metricsCollector.onConnectionClosed(event.code, event.reason || '');
    }
  }

  /**
   * Get current model name (for logging/debugging)
   */
  getModel() {
    return GEMINI_LIVE_MODEL;
  }

  /**
   * Check if session is ready to send/receive
   */
  ready() {
    return this.isReady && this.isConnected;
  }
}

module.exports = GeminiLiveSession;