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
      onAudioReceived: async (audioData, sampleRate) => {
        // Forward audio response to browser for playback
        logger.info(`[GeminiLive] onAudioReceived triggered - audio length: ${audioData.length}, rate: ${sampleRate}`);

        // Accumulate agent's audio for recording
        currentTurnAgentAudio.push(audioData);

        // Set flag to prevent echo (stop capturing while playing response)
        isPlayingResponse = true;
        logger.info('[GeminiLive] Echo prevention enabled - pausing audio capture');

        try {
          logger.info('[GeminiLive] Forwarding audio to browser for playback...');
          await page.evaluate(async (audio, rate) => {
            if (window.__arborPlayTTS) {
              console.log('[arbor] __arborPlayTTS called with audio length:', audio.length, 'rate:', rate);
              await window.__arborPlayTTS(audio, rate);
            } else {
              console.error('[arbor] __arborPlayTTS not available!');
            }
          }, audioData, sampleRate);
          logger.info('[GeminiLive] Audio playback completed');
        } catch (error) {
          logger.error('[GeminiLive] Error playing audio:', error.message);
        } finally {
          // Re-enable capture after playback (with small delay for safety)
          setTimeout(async () => {
            isPlayingResponse = false;
            logger.info('[GeminiLive] Echo prevention disabled - resuming audio capture');

            // Save agent's audio for this turn (after all chunks have been played)
            if (currentTurnAgentAudio.length > 0 && turnNumber > 0) {
              const combinedAgentAudio = currentTurnAgentAudio.join('');
              const turnNumPadded = String(turnNumber).padStart(3, '0');
              await saveAudioFile(combinedAgentAudio, `${turnNumPadded}_agent.pcm`, sampleRate);
              logger.info(`[Recording] Saved ${turnNumPadded}_agent.pcm`);

              // Clear agent audio buffer for next turn
              currentTurnAgentAudio = [];
            }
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
  let lastRemoteSpeechTime = null;
  let isRemoteSpeaking = false;
  let remoteSilenceTimer = null;
  const REMOTE_VAD_THRESHOLD = 500;
  const REMOTE_SILENCE_DURATION = 1500;

  // Recording state for conversation turns
  let turnNumber = 0;
  let currentTurnUmiAudio = [];  // Accumulate Umi's audio for current turn
  let currentTurnAgentAudio = [];  // Accumulate agent's audio for current turn

  // Helper function to save audio files
  const saveAudioFile = async (base64Audio, filename, sampleRate) => {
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

      // Save PCM file
      const pcmPath = pathMod.join(recordingsDir, filename);
      const buffer = Buffer.from(base64Audio, 'base64');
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

  await page.exposeFunction('__arborCaptureRemoteAudio', async (base64Audio, sampleRate) => {
    // This receives audio directly from WebRTC remote track (Umi's voice)
    remoteAudioChunkCount++;  // Track ALL calls

    if (remoteAudioChunkCount === 1) {
      logger.info('[RemoteCapture] First audio chunk received from browser!');
    }

    // Log every 10 chunks to see if we're receiving continuously
    if (remoteAudioChunkCount % 10 === 0) {
      logger.info(`[RemoteCapture] Total chunks received: ${remoteAudioChunkCount}`);
    }

    if (!geminiSession || !geminiSession.ready()) {
      if (remoteAudioChunkCount % 50 === 0) {
        logger.warn('[RemoteCapture] Gemini session not ready, skipping chunk', remoteAudioChunkCount,
          '(session exists:', !!geminiSession,
          'isReady:', geminiSession ? geminiSession.isReady : 'N/A',
          'isConnected:', geminiSession ? geminiSession.isConnected : 'N/A', ')');
      }
      return;
    }

    // Skip if we're playing a response (echo prevention)
    if (isPlayingResponse) {
      logger.info(`[RemoteCapture] Skipping chunk ${remoteAudioChunkCount} (playing response)`);
      return;
    }

    // Perform VAD on the audio
    const buffer = Buffer.from(base64Audio, 'base64');
    const samples = new Int16Array(buffer.buffer, buffer.byteOffset, buffer.length / 2);
    let sumSquares = 0;
    for (let i = 0; i < samples.length; i++) {
      sumSquares += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sumSquares / samples.length);
    const isSilent = rms < REMOTE_VAD_THRESHOLD;

    // Log every 5th chunk during active speech to see what's happening
    if (isRemoteSpeaking && remoteAudioChunkCount % 5 === 0) {
      logger.info(`[RemoteVAD] Chunk #${remoteAudioChunkCount}: RMS=${rms.toFixed(2)}, isSilent=${isSilent}, threshold=${REMOTE_VAD_THRESHOLD}`);
    }

    if (!isSilent) {
      // Speech detected
      if (!isRemoteSpeaking) {
        logger.info('[RemoteVAD] Umi speaking detected (RMS:', rms.toFixed(2), ')');
        isRemoteSpeaking = true;
        // Start new turn
        turnNumber++;
        currentTurnUmiAudio = [];
        currentTurnAgentAudio = [];
      }
      lastRemoteSpeechTime = Date.now();

      // Accumulate Umi's audio for recording
      currentTurnUmiAudio.push(base64Audio);

      // Clear silence timer
      if (remoteSilenceTimer) {
        logger.debug('[RemoteVAD] Clearing silence timer (speech continues)');
        clearTimeout(remoteSilenceTimer);
        remoteSilenceTimer = null;
      }

      // Send audio to Gemini
      await geminiSession.sendAudio(base64Audio, sampleRate);

      if (remoteAudioChunkCount % 20 === 0) {
        logger.info(`[RemoteCapture] Sent ${remoteAudioChunkCount} audio chunks (RMS: ${rms.toFixed(2)})`);
      }
    } else if (isRemoteSpeaking && lastRemoteSpeechTime) {
      // Silent chunk during speech - start timer
      logger.info(`[RemoteVAD] Silence detected (RMS: ${rms.toFixed(2)}), starting/resetting timer`);

      if (remoteSilenceTimer) {
        clearTimeout(remoteSilenceTimer);
      }

      remoteSilenceTimer = setTimeout(async () => {
        const silenceDuration = Date.now() - lastRemoteSpeechTime;
        logger.info(`[RemoteVAD] Silence timer fired! Duration: ${silenceDuration}ms, Required: ${REMOTE_SILENCE_DURATION}ms`);

        if (silenceDuration >= REMOTE_SILENCE_DURATION) {
          logger.info('[RemoteVAD] Umi stopped speaking - triggering Gemini response');
          isRemoteSpeaking = false;
          lastRemoteSpeechTime = null;

          // Save Umi's audio for this turn
          if (currentTurnUmiAudio.length > 0) {
            const combinedUmiAudio = currentTurnUmiAudio.join('');
            const turnNumPadded = String(turnNumber).padStart(3, '0');
            await saveAudioFile(combinedUmiAudio, `${turnNumPadded}_umi.pcm`, sampleRate);
            logger.info(`[Recording] Saved ${turnNumPadded}_umi.pcm`);
          }

          // Signal turn completion
          if (geminiSession && geminiSession.ready()) {
            geminiSession.sendRealtimeInputComplete();
          }
        }
      }, REMOTE_SILENCE_DURATION);
    }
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

