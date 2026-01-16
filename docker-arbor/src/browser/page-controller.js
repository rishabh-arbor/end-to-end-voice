/**
 * Page Controller - Manages browser page interactions
 *
 * Handles:
 * - Navigation to interview URL
 * - Audio device setup
 * - Script injection for automation
 * - Gemini Live API session management
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const GeminiLiveSession = require('../llm/gemini-live-session');

// PulseAudio capture state
let parecProcess = null;
let isCapturingAudio = false;
let isPlayingResponse = false;  // Flag to pause capture during Gemini response playback (echo prevention)

// Audio capture configuration
const CAPTURE_SAMPLE_RATE = 16000;  // Sample rate for Gemini (16kHz)
const CHUNK_DURATION_MS = 500;      // Send audio every 500ms
const CHUNK_SIZE = (CAPTURE_SAMPLE_RATE * 2 * CHUNK_DURATION_MS) / 1000;  // bytes per chunk (16-bit = 2 bytes)

// Voice Activity Detection (VAD) configuration
const VAD_SILENCE_THRESHOLD = 500;  // RMS threshold for silence (lower = more sensitive)
const VAD_SILENCE_DURATION_MS = 1500;  // How long silence before considering speech ended (1.5 seconds)
let lastSpeechTime = null;
let isSpeaking = false;
let silenceTimer = null;

/**
 * Start PulseAudio capture from virtual_speaker.monitor
 * This captures whatever plays through the speaker (Umi's voice from WebRTC)
 *
 * @param {GeminiLiveSession} geminiSession - The Gemini session to send audio to
 * @param {object} logger - Logger instance
 * @param {object} options - Additional options
 */
function startPulseAudioCapture(geminiSession, logger, options = {}) {
  if (isCapturingAudio) {
    logger.warn('[PulseCapture] Already capturing audio');
    return;
  }

  logger.info('[PulseCapture] Starting PulseAudio capture from virtual_speaker.monitor...');

  // Use parec to capture from the monitor source (whatever plays through speaker)
  parecProcess = spawn('parec', [
    '--device=virtual_speaker.monitor',  // Capture from speaker output
    '--format=s16le',                     // 16-bit signed little-endian
    '--channels=1',                       // Mono
    `--rate=${CAPTURE_SAMPLE_RATE}`,      // 16kHz for Gemini
    '--latency-msec=100',                 // Low latency
  ], {
    env: {
      ...process.env,
      PULSE_SERVER: process.env.PULSE_SERVER || 'unix:/run/pulse/native',
    }
  });

  let audioBuffer = Buffer.alloc(0);
  let chunkCount = 0;

  parecProcess.stdout.on('data', (data) => {
    // Skip audio while Gemini response is playing (echo prevention)
    if (isPlayingResponse) {
      return;
    }

    // Accumulate audio data
    audioBuffer = Buffer.concat([audioBuffer, data]);

    // Send chunks to Gemini when we have enough data
    while (audioBuffer.length >= CHUNK_SIZE) {
      const chunk = audioBuffer.slice(0, CHUNK_SIZE);
      audioBuffer = audioBuffer.slice(CHUNK_SIZE);

      // Perform Voice Activity Detection (VAD) - calculate RMS energy
      const samples = new Int16Array(chunk.buffer, chunk.byteOffset, chunk.length / 2);
      let sumSquares = 0;
      for (let i = 0; i < samples.length; i++) {
        sumSquares += samples[i] * samples[i];
      }
      const rms = Math.sqrt(sumSquares / samples.length);
      const isSilent = rms < VAD_SILENCE_THRESHOLD;

      // Debug: Log RMS values periodically
      if (chunkCount % 40 === 0) {
        logger.info(`[VAD] RMS energy: ${rms.toFixed(2)} (threshold: ${VAD_SILENCE_THRESHOLD}, silent: ${isSilent})`);
      }

      if (!isSilent) {
        // Speech detected
        if (!isSpeaking) {
          logger.info('[VAD] Speech started');
          isSpeaking = true;
        }
        lastSpeechTime = Date.now();

        // Clear any existing silence timer
        if (silenceTimer) {
          clearTimeout(silenceTimer);
          silenceTimer = null;
        }
      } else if (isSpeaking && lastSpeechTime) {
        // Currently speaking but this chunk is silent
        // Start/reset timer to detect end of speech
        if (silenceTimer) {
          clearTimeout(silenceTimer);
        }

        silenceTimer = setTimeout(() => {
          const silenceDuration = Date.now() - lastSpeechTime;
          if (silenceDuration >= VAD_SILENCE_DURATION_MS) {
            logger.info('[VAD] Speech ended - triggering Gemini response');
            isSpeaking = false;
            lastSpeechTime = null;

            // Signal turn completion to Gemini
            if (geminiSession && geminiSession.ready()) {
              geminiSession.sendRealtimeInputComplete();
            }
          }
        }, VAD_SILENCE_DURATION_MS);
      }

      // Convert to base64 and send to Gemini
      const base64Audio = chunk.toString('base64');

      if (geminiSession && geminiSession.ready()) {
        geminiSession.sendAudio(base64Audio, CAPTURE_SAMPLE_RATE);
        chunkCount++;

        if (chunkCount % 20 === 0) {  // Log every 10 seconds
          logger.info(`[PulseCapture] Sent ${chunkCount} audio chunks to Gemini`);
        }
      } else {
        if (chunkCount === 0) {
          logger.warn('[PulseCapture] Gemini session not ready - cannot send audio (session:', !!geminiSession, 'ready:', geminiSession ? geminiSession.ready() : 'N/A', ')');
        }
      }
    }
  });

  parecProcess.stderr.on('data', (data) => {
    logger.warn('[PulseCapture] parec stderr:', data.toString());
  });

  parecProcess.on('error', (err) => {
    logger.error('[PulseCapture] parec error:', err.message);
    isCapturingAudio = false;
  });

  parecProcess.on('close', (code) => {
    logger.info(`[PulseCapture] parec exited with code ${code}`);
    isCapturingAudio = false;
  });

  isCapturingAudio = true;
  logger.info('[PulseCapture] ✓ Audio capture started');
}

/**
 * Stop PulseAudio capture
 */
function stopPulseAudioCapture() {
  if (parecProcess) {
    parecProcess.kill();
    parecProcess = null;
    isCapturingAudio = false;
    console.log('[PulseCapture] Audio capture stopped');
  }
}

/**
 * Set response playing state (for echo prevention)
 * @param {boolean} playing - Whether Gemini response audio is currently playing
 */
function setResponsePlaying(playing) {
  isPlayingResponse = playing;
}

/**
 * Navigate to the interview URL
 * @param {Page} page - Puppeteer page instance
 * @param {string} url - Interview URL
 */
async function navigateToInterview(page, url) {
  console.log('[page] Navigating to:', url);
  
  // Set up console message forwarding
  page.on('console', (msg) => {
    const type = msg.type();
    const text = msg.text();
    if (type === 'error') {
      console.error('[page-console]', text);
    } else if (type === 'warning') {
      console.warn('[page-console]', text);
    } else {
      console.log('[page-console]', text);
    }
  });
  
  // Handle page errors
  page.on('pageerror', (error) => {
    console.error('[page-error]', error.message);
  });
  
  // Handle requests (for debugging)
  page.on('requestfailed', (request) => {
    console.warn('[page-request-failed]', request.url(), request.failure()?.errorText);
  });
  
  // Navigate with timeout
  await page.goto(url, {
    waitUntil: 'networkidle2',
    timeout: 60000,
  });
  
  console.log('[page] ✓ Navigation complete');
  console.log('[page] Page title:', await page.title());
}

/**
 * Set up audio devices to use PulseAudio virtual devices
 * @param {Page} page - Puppeteer page instance
 * @param {string} url - The interview URL (to grant permissions for)
 */
async function setupAudioDevices(page, url) {
  console.log('[audio] Setting up audio device permissions...');
  
  try {
    // Parse the URL to get the origin
    const urlObj = new URL(url);
    const origin = urlObj.origin;
    
    // Override permissions for the interview site
    const context = page.browserContext();
    await context.overridePermissions(origin, [
      'microphone',
      'camera',
      'notifications',
    ]);
    
    console.log('[audio] ✓ Audio permissions configured for:', origin);
  } catch (error) {
    console.warn('[audio] Could not set permissions:', error.message);
    console.log('[audio] Continuing without explicit permissions (using browser flags instead)');
  }
}

/**
 * Inject the automation script into the page
 * @param {Page} page - Puppeteer page instance
 * @param {object} options - Configuration options
 */
async function injectAutomation(page, options = {}) {
  const {
    password = '',
    geminiApiKey = '',
    logger = console,
    metricsCollector = null,  // Optional metrics collector for tracking interview metrics
  } = options;
  
  console.log('[inject] Injecting automation script...');
  
  // Wait for page to be ready
  await page.waitForTimeout(2000);
  
  // Read the injected script
  const scriptPath = path.join(__dirname, '..', '..', 'scripts', 'injected-automation.js');
  let scriptContent;
  
  try {
    scriptContent = fs.readFileSync(scriptPath, 'utf8');
  } catch (error) {
    console.warn('[inject] Could not read external script, using inline version');
    scriptContent = getInlineAutomationScript();
  }
  
  // IMPORTANT: Expose functions BEFORE injecting the script!
  // Set up message handler for communication from page
  await page.exposeFunction('__arborLog', (level, ...args) => {
    const logFn = logger[level] || logger.info || console.log;
    logFn('[page]', ...args);
  });
  
  // Initialize Gemini Live API session using SDK
  let geminiSession = null;

  if (geminiApiKey) {
    logger.info('[GeminiLive] Initializing Live API session with SDK...');

    geminiSession = new GeminiLiveSession({
      apiKey: geminiApiKey,
      logger: logger,
      metricsCollector: metricsCollector,  // Pass metrics collector for tracking
      onAudioReceived: async (audioData, sampleRate) => {
        // Forward audio response to browser for playback
        logger.info(`[GeminiLive] onAudioReceived triggered - audio length: ${audioData.length}, rate: ${sampleRate}`);

        // Save UMI's audio for this turn ONLY ONCE (first time we receive agent audio for this turn)
        // This prevents overwrites when onAudioReceived is called multiple times per Gemini response
        if (currentTurnUmiAudio.length > 0 && turnNumber > 0 && umiAudioSavedForTurn < turnNumber) {
          // Notify metrics of user speech end (Gemini detected end of speech)
          if (metricsCollector) {
            metricsCollector.onUserSpeechEnd(Date.now());
          }

          const turnNumPadded = String(turnNumber).padStart(3, '0');
          // UMI audio is captured at 16kHz - pass array of chunks (not joined string)
          await saveAudioFile(currentTurnUmiAudio, `${turnNumPadded}_umi.pcm`, 16000);
          logger.info(`[Recording] Saved ${turnNumPadded}_umi.pcm (${currentTurnUmiAudio.length} chunks)`);
          umiAudioSavedForTurn = turnNumber;  // Mark as saved - won't save again for this turn
          // DON'T clear currentTurnUmiAudio here - let it keep accumulating in case more comes in
          // It will be cleared when the next turn starts
        }

        // Accumulate agent's audio for recording
        currentTurnAgentAudio.push(audioData);

        // Set flag to prevent echo (stop capturing while playing response)
        isPlayingResponse = true;
        logger.info('[GeminiLive] Echo prevention enabled - pausing audio capture');

        try {
          logger.info('[GeminiLive] Forwarding audio to browser for playback...');

          // Calculate actual audio duration from data size
          // base64 string → actual bytes: multiply by 0.75
          // PCM audio duration: bytes / (sampleRate * bytesPerSample)
          // 16-bit audio = 2 bytes per sample
          const audioBytes = audioData.length * 0.75;
          const audioDurationMs = Math.round((audioBytes / (sampleRate * 2)) * 1000);
          logger.info(`[GeminiLive] Calculated audio duration: ${audioDurationMs}ms`);

          const playbackStartTime = Date.now();

          // Notify metrics of playback start
          if (metricsCollector) {
            metricsCollector.onPlaybackStart(playbackStartTime);
          }

          await page.evaluate(async (audio, rate) => {
            if (window.__arborPlayTTS) {
              console.log('[arbor] __arborPlayTTS called with audio length:', audio.length, 'rate:', rate);
              await window.__arborPlayTTS(audio, rate);
            } else {
              console.error('[arbor] __arborPlayTTS not available!');
            }
          }, audioData, sampleRate);
          logger.info('[GeminiLive] Audio playback completed');

          // Notify metrics of playback end with calculated end time based on audio duration
          if (metricsCollector) {
            // Use calculated duration for accurate answer duration measurement
            const playbackEndTime = playbackStartTime + audioDurationMs;
            metricsCollector.onPlaybackEnd(playbackEndTime, audioDurationMs);
          }
        } catch (error) {
          logger.error('[GeminiLive] Error playing audio:', error.message);
        } finally {
          // Re-enable capture after playback (with small delay for safety)
          setTimeout(async () => {
            isPlayingResponse = false;
            logger.info('[GeminiLive] Echo prevention disabled - resuming audio capture');

            // Save agent's audio for this turn (after all chunks have been played)
            if (currentTurnAgentAudio.length > 0 && turnNumber > 0) {
              const turnNumPadded = String(turnNumber).padStart(3, '0');
              // Pass array of chunks (not joined string) for proper concatenation
              await saveAudioFile(currentTurnAgentAudio, `${turnNumPadded}_agent.pcm`, sampleRate);
              logger.info(`[Recording] Saved ${turnNumPadded}_agent.pcm (${currentTurnAgentAudio.length} chunks)`);

              // Clear agent audio buffer for next turn
              currentTurnAgentAudio = [];
            }

            // Mark that agent just finished speaking - next UMI audio will start a new turn
            agentJustFinishedSpeaking = true;
            logger.info('[Recording] Agent turn complete - next UMI audio will start turn ' + (turnNumber + 1));
          }, 500);
        }
      },
      onTranscriptReceived: async (text) => {
        // Log transcript if available
        logger.debug('[GeminiLive] Transcript:', text.substring(0, 100));

        if (options.conversationLogger) {
          await options.conversationLogger.logLLM('Generated response', text);
        }
      },
      onError: (error) => {
        logger.error('[GeminiLive] Session error:', error.message);
      }
    });

    // Connect to Live API
    await geminiSession.connect();
    logger.info(`[GeminiLive] ✓ Connected using model: ${geminiSession.getModel()}`);
    logger.info(`[GeminiLive] Session state after connect: isReady=${geminiSession.isReady}, isConnected=${geminiSession.isConnected}`);

    // NOTE: PulseAudio capture disabled - we're now using direct WebRTC capture which is more reliable
    // PulseAudio capture was sending silence continuously which interfered with turn detection
    // startPulseAudioCapture(geminiSession, logger, options);
    logger.info('[Audio] Using direct WebRTC capture only (PulseAudio capture disabled)');
  }

  // Log session state right before exposing functions
  logger.info(`[GeminiLive] About to expose functions. Session state: exists=${!!geminiSession}, ready=${geminiSession ? geminiSession.ready() : 'N/A'}`);
  if (geminiSession) {
    logger.info(`[GeminiLive] Session flags: isReady=${geminiSession.isReady}, isConnected=${geminiSession.isConnected}`);
  }

  // Set up audio data handler - bridge from browser to Gemini Live API
  await page.exposeFunction('__arborSendAudio', async (base64Audio, sampleRate) => {
    // Send audio to Gemini Live API via SDK
    if (geminiSession && geminiSession.ready()) {
      await geminiSession.sendAudio(base64Audio, sampleRate);
    } else {
      logger.warn('[GeminiLive] Session not ready, cannot send audio');
    }
  });

  // Set up remote audio capture - capture Umi's voice directly from WebRTC
  let remoteAudioChunkCount = 0;
  let lastAudioChunkTime = null;
  let turnCompletionTimer = null;
  const TURN_COMPLETION_SILENCE_MS = 5000;  // Wait 5 seconds of silence before signaling turn complete

  // Recording state for conversation turns
  let turnNumber = 0;
  let currentTurnUmiAudio = [];  // Accumulate Umi's audio for current turn
  let currentTurnAgentAudio = [];  // Accumulate agent's audio for current turn
  let agentJustFinishedSpeaking = false;  // Flag to track when agent finished, so next audio starts new turn
  let umiAudioSavedForTurn = 0;  // Track which turn we've already saved UMI audio for (prevents overwrites)

  // Helper function to save audio files
  // Accepts either a single base64 string OR an array of base64 chunks
  const saveAudioFile = async (base64AudioOrChunks, filename, sampleRate) => {
    const fs = require('fs');
    const pathMod = require('path');
    const { spawn } = require('child_process');

    try {
      // Create recordings directory
      const recordingsDir = pathMod.join(__dirname, '..', '..', 'recordings');
      const mp3Dir = pathMod.join(recordingsDir, 'mp3');
      if (!fs.existsSync(recordingsDir)) {
        fs.mkdirSync(recordingsDir, { recursive: true });
      }
      if (!fs.existsSync(mp3Dir)) {
        fs.mkdirSync(mp3Dir, { recursive: true });
      }

      // Handle array of base64 chunks vs single base64 string
      let buffer;
      if (Array.isArray(base64AudioOrChunks)) {
        // Decode each chunk separately and concatenate the raw PCM buffers
        const buffers = base64AudioOrChunks.map(chunk => Buffer.from(chunk, 'base64'));
        buffer = Buffer.concat(buffers);
        logger.info(`[Recording] Concatenated ${base64AudioOrChunks.length} chunks into ${buffer.length} bytes`);
      } else {
        // Single base64 string
        buffer = Buffer.from(base64AudioOrChunks, 'base64');
      }

      // Save PCM file
      const pcmPath = pathMod.join(recordingsDir, filename);
      fs.writeFileSync(pcmPath, buffer);

      // Convert to MP3 using ffmpeg
      const mp3Filename = filename.replace('.pcm', '.mp3');
      const mp3Path = pathMod.join(mp3Dir, mp3Filename);

      const ffmpeg = spawn('ffmpeg', [
        '-f', 's16le',           // Input format: signed 16-bit little-endian
        '-ar', String(sampleRate), // Sample rate
        '-ac', '1',              // Mono
        '-i', pcmPath,           // Input file
        '-y',                    // Overwrite output file
        mp3Path                  // Output file
      ]);

      await new Promise((resolve, reject) => {
        ffmpeg.on('close', (code) => {
          if (code === 0) {
            logger.debug(`[Recording] Converted ${filename} to MP3`);
            resolve();
          } else {
            reject(new Error(`ffmpeg exited with code ${code}`));
          }
        });
        ffmpeg.on('error', reject);
      });

    } catch (error) {
      logger.error('[Recording] Error saving audio file:', error.message);
    }
  };

  // Helper function to process audio chunks asynchronously (non-blocking)
  const processAudioChunk = async (base64Audio, sampleRate, chunkNum) => {
    try {
      if (!geminiSession || !geminiSession.ready()) {
        if (chunkNum <= 5 || chunkNum % 50 === 0) {
          logger.warn(`[RemoteCapture] Gemini session not ready, skipping chunk ${chunkNum}`);
        }
        return;
      }

      // Skip if we're playing a response (echo prevention)
      if (isPlayingResponse) {
        if (chunkNum <= 5 || chunkNum % 50 === 0) {
          logger.debug(`[RemoteCapture] Skipping chunk ${chunkNum} - response is playing`);
        }
        return;
      }

      // Accumulate Umi's audio for recording
      currentTurnUmiAudio.push(base64Audio);

      // Send audio to Gemini (fire and forget - don't block)
      geminiSession.sendAudio(base64Audio, sampleRate).then(() => {
        if (chunkNum % 10 === 0) {
          logger.info(`[RemoteCapture] ✓ Sent chunk #${chunkNum} to Gemini (${sampleRate}Hz)`);
        }
      }).catch((error) => {
        logger.error(`[RemoteCapture] Error sending chunk #${chunkNum}:`, error.message);
      });

    } catch (error) {
      logger.error(`[RemoteCapture] Error processing chunk #${chunkNum}:`, error.message);
    }
  };

  // ============================================================
  // POLLING-BASED AUDIO CAPTURE (bypasses exposeFunction limitations)
  // Browser queues chunks locally, Node.js polls to retrieve them
  // ============================================================

  // Start polling for audio chunks from the browser
  let pollingInterval = null;
  let consecutiveEmptyPolls = 0;
  const POLL_INTERVAL_MS = 200;  // Poll every 200ms
  const MAX_EMPTY_POLLS_BEFORE_TURN_COMPLETE = 25;  // 5 seconds of no chunks = turn complete

  const pollForAudioChunks = async () => {
    try {
      // Get queued chunks from browser
      const result = await page.evaluate(() => {
        if (!window.__arborAudioQueue) {
          return { chunks: [], count: 0 };
        }
        // Drain the queue
        const chunks = window.__arborAudioQueue.splice(0, window.__arborAudioQueue.length);
        return {
          chunks: chunks,
          count: window.__arborAudioChunkCount || 0
        };
      });

      if (result.chunks.length > 0) {
        consecutiveEmptyPolls = 0;  // Reset empty poll counter

        logger.info(`[RemoteCapture] Polled ${result.chunks.length} chunks from browser (total: ${result.count})`);

        for (const chunk of result.chunks) {
          remoteAudioChunkCount++;
          const chunkNum = remoteAudioChunkCount;
          lastAudioChunkTime = Date.now();

          // Start new turn if: first chunk ever OR agent just finished speaking
          if (chunkNum === 1 || agentJustFinishedSpeaking) {
            turnNumber++;
            logger.info(`[RemoteCapture] Starting turn ${turnNumber} (chunk #${chunkNum}, agentJustFinished=${agentJustFinishedSpeaking})`);
            currentTurnUmiAudio = [];
            currentTurnAgentAudio = [];
            agentJustFinishedSpeaking = false;  // Reset flag

            // Notify metrics of user speech start (new turn)
            if (metricsCollector) {
              metricsCollector.onUserSpeechStart(Date.now());
            }
          }

          // Clear turn completion timer (still receiving audio)
          if (turnCompletionTimer) {
            clearTimeout(turnCompletionTimer);
            turnCompletionTimer = null;
          }

          // Process the chunk
          await processAudioChunk(chunk.data, chunk.rate, chunkNum);
        }
      } else {
        consecutiveEmptyPolls++;

        // With automatic VAD enabled (default), Gemini will automatically detect
        // speech pauses and respond. We do NOT send manual turn completion signals
        // as that causes error 1007 "invalid argument".
        // Just log when we detect silence for debugging.
        if (consecutiveEmptyPolls === MAX_EMPTY_POLLS_BEFORE_TURN_COMPLETE && remoteAudioChunkCount > 0) {
          logger.info(`[RemoteCapture] Silence detected (5s) - waiting for Gemini VAD to respond automatically (sent ${remoteAudioChunkCount} chunks)`);
        }
      }
    } catch (error) {
      logger.error('[RemoteCapture] Polling error:', error.message);
    }
  };

  // Start the polling loop
  pollingInterval = setInterval(pollForAudioChunks, POLL_INTERVAL_MS);
  logger.info(`[RemoteCapture] Started polling for audio chunks every ${POLL_INTERVAL_MS}ms`);

  // exposeFunction for direct audio capture from browser
  // This is used by setupWebRTCAudioRouting() in injected-automation.js
  await page.exposeFunction('__arborCaptureRemoteAudio', async (base64Audio, sampleRate) => {
    remoteAudioChunkCount++;
    const chunkNum = remoteAudioChunkCount;
    lastAudioChunkTime = Date.now();

    // Start new turn if: first chunk ever OR agent just finished speaking
    if (chunkNum === 1 || agentJustFinishedSpeaking) {
      turnNumber++;
      logger.info(`[RemoteCapture] Starting turn ${turnNumber} (chunk #${chunkNum}, agentJustFinished=${agentJustFinishedSpeaking})`);
      currentTurnUmiAudio = [];
      currentTurnAgentAudio = [];
      agentJustFinishedSpeaking = false;  // Reset flag

      // Notify metrics of user speech start (new turn)
      if (metricsCollector) {
        metricsCollector.onUserSpeechStart(Date.now());
      }
    }

    if (chunkNum <= 5 || chunkNum % 20 === 0) {
      logger.info(`[RemoteCapture] Received chunk #${chunkNum} via exposeFunction (${sampleRate}Hz) [turn ${turnNumber}]`);
    }

    // Process the chunk - send to Gemini
    await processAudioChunk(base64Audio, sampleRate, chunkNum);
    return true;
  });
  
  // Set up audio file saver - saves audio files to recordings directory and converts to MP3
  await page.exposeFunction('__arborSaveAudioFile', async (base64Audio, filename, sampleRate) => {
    const fs = require('fs');
    const pathMod = require('path');
    const { spawn } = require('child_process');

    try {
      // Create recordings directory in project root
      const recordingsDir = pathMod.join(__dirname, '..', '..', 'recordings');
      const mp3Dir = pathMod.join(recordingsDir, 'mp3');
      if (!fs.existsSync(recordingsDir)) {
        fs.mkdirSync(recordingsDir, { recursive: true });
      }
      if (!fs.existsSync(mp3Dir)) {
        fs.mkdirSync(mp3Dir, { recursive: true });
      }

      // Decode base64 to buffer
      const buffer = Buffer.from(base64Audio, 'base64');

      // Save PCM file
      const filePath = pathMod.join(recordingsDir, filename);
      fs.writeFileSync(filePath, buffer);

      console.log(`[audio-file] Saved: ${filename} (${buffer.length} bytes, ${sampleRate || 'unknown'}Hz)`);

      // Auto-convert to MP3
      const mp3Filename = filename.replace('.pcm', '.mp3');
      const mp3Path = pathMod.join(mp3Dir, mp3Filename);
      const rate = sampleRate || (filename.includes('_umi') ? 48000 : 24000);

      // Run ffmpeg to convert PCM to MP3
      const ffmpeg = spawn('ffmpeg', [
        '-y',                    // Overwrite output
        '-f', 's16le',           // Input format: signed 16-bit little-endian
        '-ar', String(rate),     // Sample rate
        '-ac', '1',              // Mono
        '-i', filePath,          // Input file
        '-codec:a', 'libmp3lame',
        '-qscale:a', '2',        // High quality
        mp3Path                  // Output file
      ], { stdio: 'pipe' });

      ffmpeg.on('close', (code) => {
        if (code === 0) {
          console.log(`[audio-file] ✓ Converted to MP3: ${mp3Filename}`);
        } else {
          console.warn(`[audio-file] ffmpeg exit code: ${code}`);
        }
      });

      ffmpeg.on('error', (err) => {
        console.warn(`[audio-file] ffmpeg not available: ${err.message}`);
      });

      return filePath;
    } catch (e) {
      console.error('[audio-file] Save error:', e.message);
      return null;
    }
  });

  // Set up conversation logger bridge
  await page.exposeFunction('__arborConversationLog', async (type, event, details) => {
    if (options.conversationLogger) {
      try {
        switch (type) {
          case 'umi':
            await options.conversationLogger.logUmi(event, details);
            break;
          case 'stt':
            await options.conversationLogger.logSTT(event, details);
            break;
          case 'llm':
            await options.conversationLogger.logLLM(event, details);
            break;
          case 'tts':
            await options.conversationLogger.logTTS(event, details);
            break;
          case 'bot':
            await options.conversationLogger.logBot(event, details);
            break;
          case 'separator':
            await options.conversationLogger.writeSeparator(event);
            break;
        }
      } catch (e) {
        console.error('[conversation-log] Error:', e.message);
      }
    }
  });
  
  // Expose function to manually signal turn completion (for browser-side use)
  await page.exposeFunction('__arborSignalTurnComplete', async () => {
    // Clear any pending automatic turn completion timer
    if (turnCompletionTimer) {
      clearTimeout(turnCompletionTimer);
      turnCompletionTimer = null;
    }

    if (geminiSession && geminiSession.ready() && !isPlayingResponse) {
      logger.info('[RemoteCapture] Manual turn completion signaled from browser');
      try {
        await geminiSession.sendRealtimeInputComplete();
        logger.info('[RemoteCapture] ✓ Turn completion signaled to Gemini');
      } catch (error) {
        logger.error('[RemoteCapture] Error signaling turn completion:', error.message);
      }
    } else {
      logger.warn('[RemoteCapture] Cannot signal turn completion - session not ready or response playing');
    }
  });

  // Set up audio playback handler - plays Gemini response through PulseAudio
  await page.exposeFunction('__arborPlayAudio', async (base64Audio, sampleRate) => {
    const { spawn } = require('child_process');
    const fs = require('fs');
    const os = require('os');
    const pathMod = require('path');

    return new Promise((resolve) => {
      try {
        // Decode base64 to raw PCM
        const buffer = Buffer.from(base64Audio, 'base64');

        // Create temp file for the audio
        const tmpFile = pathMod.join(os.tmpdir(), `gemini_response_${Date.now()}.raw`);
        fs.writeFileSync(tmpFile, buffer);

        console.log('[audio] Playing Gemini response via paplay:', buffer.length, 'bytes, rate:', sampleRate);

        // Clear any pending turn completion timer (we're responding now)
        if (turnCompletionTimer) {
          clearTimeout(turnCompletionTimer);
          turnCompletionTimer = null;
        }

        // PAUSE audio capture while response is playing (echo prevention)
        setResponsePlaying(true);

        // Play through PulseAudio using paplay
        const paplay = spawn('paplay', [
          '--raw',
          '--format=s16le',
          '--channels=1',
          `--rate=${sampleRate || 24000}`,
          tmpFile
        ], {
          env: {
            ...process.env,
            PULSE_SERVER: process.env.PULSE_SERVER || 'unix:/run/pulse/native',
            XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || '/run/pulse'
          }
        });
        
        paplay.stdout.on('data', (data) => {
          console.log('[paplay]', data.toString());
        });
        
        paplay.stderr.on('data', (data) => {
          console.log('[paplay-err]', data.toString());
        });
        
        paplay.on('close', (code) => {
          // RESUME audio capture after response finishes
          setResponsePlaying(false);
          try { fs.unlinkSync(tmpFile); } catch (e) {}
          if (code !== 0) {
            console.error('[audio] paplay exited with code:', code);
          }
          resolve();
        });

        paplay.on('error', (err) => {
          // RESUME audio capture on error
          setResponsePlaying(false);
          console.error('[audio] paplay error:', err.message);
          try { fs.unlinkSync(tmpFile); } catch (e) {}
          resolve();
        });

        // Timeout safety
        setTimeout(() => {
          setResponsePlaying(false);
          paplay.kill();
          try { fs.unlinkSync(tmpFile); } catch (e) {}
          resolve();
        }, 30000);  // 30 second timeout for longer responses

      } catch (e) {
        setResponsePlaying(false);
        console.error('[audio] Playback error:', e.message);
        resolve();
      }
    });
  });

  // Set up interview end handler - triggered when browser detects interview completion
  await page.exposeFunction('__arborInterviewEnded', async () => {
    logger.info('[Interview] 🏁 Interview completed - initiating graceful shutdown');

    try {
      // Stop Gemini session if active
      if (geminiSession) {
        logger.info('[Interview] Closing Gemini session...');
        await geminiSession.close();
      }

      // Give time for any final recordings to be written
      logger.info('[Interview] Waiting for final recordings to flush...');
      await new Promise(resolve => setTimeout(resolve, 2000));

      // Generate final metrics report if available
      if (metricsCollector) {
        logger.info('[Interview] Generating metrics report...');
        try {
          const report = metricsCollector.generateReport();
          if (report) {
            const fs = require('fs');
            const pathMod = require('path');
            const reportsDir = pathMod.join(__dirname, '..', '..', 'reports');
            fs.mkdirSync(reportsDir, { recursive: true });
            const reportPath = pathMod.join(reportsDir, `interview-report-${report.session.sessionId}.json`);
            fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
            logger.info(`[Interview] Metrics report saved: ${reportPath}`);
          }
        } catch (e) {
          logger.error('[Interview] Failed to save metrics report:', e.message);
        }
      }

      logger.info('[Interview] Exiting process (will trigger post-processing)...');

      // Exit cleanly - this will trigger the post-processing in docker-entrypoint.sh
      process.exit(0);

    } catch (e) {
      logger.error('[Interview] Error during shutdown:', e.message);
      process.exit(1);
    }
  });

  console.log('[inject] ✓ Node.js bridge functions exposed');
  
  // Execute the script in page context with the values as parameters
  // Set variables directly in window scope, then run script
  await page.evaluate((script, pwd, apiKey) => {
    // Set global variables first - these will be used by the script
    window.__ARBOR_CONFIG = {
      PASSWORD: pwd || '',
      GEMINI_API_KEY: apiKey || ''
    };
    
    // Replace variable assignments to use window config
    // Match the exact format from the script file
    let finalScript = script
      .replace(/var PASSWORD = ['"]__PASSWORD__['"];/g, `var PASSWORD = window.__ARBOR_CONFIG.PASSWORD;`)
      .replace(/var GEMINI_API_KEY = ['"]__GEMINI_API_KEY__['"];/g, `var GEMINI_API_KEY = window.__ARBOR_CONFIG.GEMINI_API_KEY;`);
    
    // Also replace any remaining placeholders (fallback)
    finalScript = finalScript
      .replace(/__PASSWORD__/g, (pwd || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"'))
      .replace(/__GEMINI_API_KEY__/g, (apiKey || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"'));
    
    // Debug - verify the replacement
    console.log('[inject] API key length:', apiKey ? apiKey.length : 0);
    console.log('[inject] GEMINI_API_KEY in script:', finalScript.includes('window.__ARBOR_CONFIG.GEMINI_API_KEY') ? 'YES' : 'NO');
    console.log('[inject] Still has placeholder:', finalScript.includes('__GEMINI_API_KEY__') ? 'YES' : 'NO');
    
    if (!apiKey || apiKey.length < 10) {
      console.warn('[inject] WARNING: API key seems invalid!');
    }
    
    eval(finalScript);
    
    // Verify after eval
    if (typeof window.GEMINI_API_KEY !== 'undefined') {
      console.log('[inject] GEMINI_API_KEY variable exists, length:', window.GEMINI_API_KEY ? window.GEMINI_API_KEY.length : 0);
    }
  }, scriptContent, password, geminiApiKey);
  
  console.log('[inject] ✓ Automation script injected');
}

/**
 * Inline automation script (fallback if external file not found)
 */
function getInlineAutomationScript() {
  return `
(function() {
  console.log('[arbor] Inline automation script starting...');
  
  var PASSWORD = '__PASSWORD__';
  var GEMINI_API_KEY = '__GEMINI_API_KEY__';
  
  // ============================================================
  // AUTO-CLICK AUTOMATION
  // ============================================================
  
  var tickCounter = 0;
  setInterval(function() {
    try {
      tickCounter++;
      
      // Fill password field
      var pwd = document.querySelector('input[type="password"]');
      if (pwd && !pwd.value && PASSWORD) {
        pwd.focus();
        pwd.value = PASSWORD;
        pwd.dispatchEvent(new Event('input', { bubbles: true }));
        console.log('[arbor] Filled password');
      }
      
      // Click progress buttons
      var btns = document.querySelectorAll('button, [role="button"]');
      for (var i = 0; i < btns.length; i++) {
        var btn = btns[i];
        var txt = (btn.innerText || '').toLowerCase();
        if (txt.includes('get started') || txt.includes('start voice') || 
            txt.includes('skip') || txt.includes('continue') || 
            txt.includes('begin') || txt.includes('next')) {
          var style = window.getComputedStyle(btn);
          if (style.display !== 'none' && style.visibility !== 'hidden') {
            btn.click();
            console.log('[arbor] Clicked: ' + txt.slice(0, 30));
            break;
          }
        }
      }
    } catch (e) {
      console.error('[arbor] Auto-click error:', e);
    }
  }, 2000);
  
  // ============================================================
  // AUDIO CAPTURE & PROCESSING
  // ============================================================
  
  var audioContext = null;
  var captureStream = null;
  var isCapturing = false;
  
  async function startAudioCapture() {
    if (isCapturing) return;
    
    try {
      console.log('[arbor] Starting audio capture...');
      
      // Get audio from virtual mic (PulseAudio will route speaker output here)
      captureStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1
        },
        video: false
      });
      
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
      var source = audioContext.createMediaStreamSource(captureStream);
      
      // Create processor for capturing audio data
      var bufferSize = 4096;
      var pcmBuffer = [];
      var SAMPLES_PER_CHUNK = audioContext.sampleRate * 2; // 2 seconds
      
      // Use AudioWorklet if available, fallback to ScriptProcessor
      if (audioContext.audioWorklet) {
        var workletCode = 'class PCMProcessor extends AudioWorkletProcessor { process(inputs){ if(inputs[0]&&inputs[0][0]) this.port.postMessage(inputs[0][0]); return true;} } registerProcessor("pcm-processor", PCMProcessor);';
        var blob = new Blob([workletCode], { type: 'application/javascript' });
        var url = URL.createObjectURL(blob);
        
        await audioContext.audioWorklet.addModule(url);
        var workletNode = new AudioWorkletNode(audioContext, 'pcm-processor');
        
        workletNode.port.onmessage = function(ev) {
          var f32 = ev.data;
          for (var i = 0; i < f32.length; i++) {
            var s = Math.max(-1, Math.min(1, f32[i]));
            pcmBuffer.push(s < 0 ? s * 0x8000 : s * 0x7FFF);
          }
          
          if (pcmBuffer.length >= SAMPLES_PER_CHUNK) {
            sendAudioChunk(pcmBuffer.slice(0, SAMPLES_PER_CHUNK), audioContext.sampleRate);
            pcmBuffer = pcmBuffer.slice(SAMPLES_PER_CHUNK);
          }
        };
        
        source.connect(workletNode);
        workletNode.connect(audioContext.destination);
      }
      
      isCapturing = true;
      console.log('[arbor] ✓ Audio capture started');
      
    } catch (e) {
      console.error('[arbor] Audio capture failed:', e.message);
    }
  }
  
  function sendAudioChunk(pcmData, sampleRate) {
    try {
      var pcm16 = new Int16Array(pcmData);
      var bytes = new Uint8Array(pcm16.buffer);
      var binary = '';
      for (var i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      var base64 = btoa(binary);
      
      // Send to Node.js process
      if (window.__arborSendAudio) {
        window.__arborSendAudio(base64, sampleRate);
      }
    } catch (e) {
      console.error('[arbor] Send audio error:', e.message);
    }
  }
  
  // ============================================================
  // TTS PLAYBACK
  // ============================================================
  
  var ttsContext = null;
  var ttsQueue = [];
  var isPlayingTTS = false;
  
  window.__arborPlayTTS = function(base64Audio, sampleRate) {
    try {
      if (!ttsContext) {
        ttsContext = new (window.AudioContext || window.webkitAudioContext)();
      }
      
      // Decode base64 to PCM
      var binary = atob(base64Audio);
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      
      var pcm16 = new Int16Array(bytes.buffer);
      var float32 = new Float32Array(pcm16.length);
      for (var i = 0; i < pcm16.length; i++) {
        float32[i] = pcm16[i] / 32768.0;
      }
      
      // Create audio buffer and play
      var buffer = ttsContext.createBuffer(1, float32.length, sampleRate || 24000);
      buffer.getChannelData(0).set(float32);
      
      ttsQueue.push(buffer);
      playNextTTS();
      
    } catch (e) {
      console.error('[arbor] TTS playback error:', e.message);
    }
  };
  
  function playNextTTS() {
    if (isPlayingTTS || ttsQueue.length === 0) return;
    
    isPlayingTTS = true;
    var buffer = ttsQueue.shift();
    
    var source = ttsContext.createBufferSource();
    source.buffer = buffer;
    
    // Boost volume
    var gain = ttsContext.createGain();
    gain.gain.value = 5.0;
    source.connect(gain);
    gain.connect(ttsContext.destination);
    
    source.onended = function() {
      isPlayingTTS = false;
      playNextTTS();
    };
    
    source.start(0);
  }
  
  // ============================================================
  // INITIALIZE
  // ============================================================
  
  // Start audio capture after a delay
  setTimeout(startAudioCapture, 5000);
  
  console.log('[arbor] ✓ Automation script initialized');
})();
`;
}

module.exports = {
  navigateToInterview,
  setupAudioDevices,
  injectAutomation,
};

