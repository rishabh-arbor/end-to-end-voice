/**
 * Injected Automation Script
 *
 * This script is injected into the interview page and handles:
 * - Auto-clicking progress buttons (Get Started, Continue, etc.)
 * - Filling password fields
 * - Audio playback via PulseAudio (Gemini responses)
 * - Conversation state management
 * - Communication with the Node.js host process
 *
 * NOTE: Audio CAPTURE is now handled by PulseAudio parec in Node.js (page-controller.js)
 * which captures from virtual_speaker.monitor. This script only handles playback.
 *
 * Placeholders replaced at runtime:
 * - __PASSWORD__ - Interview password
 */

(function() {
  'use strict';
  
  console.log('[arbor] Injected automation script starting...');
  
  // ============================================================
  // CONFIGURATION (replaced at runtime by page-controller.js)
  // ============================================================

  let PASSWORD = '__PASSWORD__';
  
  // Timing configuration
  const AUTO_CLICK_INTERVAL_MS = 2000;
  const RESPONSE_DELAY_MS = 12000;  // Increased to 12 seconds to wait for complete questions (prevents premature cutoff)
  const COOLDOWN_MS = 15000;
  
  // ============================================================
  // STATE
  // ============================================================
  
  let isInitialized = false;
  let tickCounter = 0;
  
  // Audio state (capture now handled by PulseAudio in Node.js)
  let isCapturing = false;
  
  // Playback state
  let playbackContext = null;
  const playbackQueue = [];
  let isPlayingTTS = false;
  
  // Conversation state
  let transcriptBuffer = '';
  let isWaitingForResponse = false;
  let responseTimer = null;
  let cooldownTimer = null;
  let noAudioTimer = null;  // Timer to check if agent didn't hear anything
  let lastTranscriptionTime = null;  // Track when we last heard from interviewer
  let lastQuestion = '';  // Track the last question asked to detect repeats
  let isInCooldown = false;  // Prevent multiple cooldown calls
  let hasAskedToRepeat = false;  // Prevent "no audio heard" loop
  
  // Audio file tracking with turn counter for sequential naming
  let capturedAudioChunks = [];  // Accumulate captured audio chunks
  let responseAudioChunks = [];  // Accumulate response audio chunks
  let turnCounter = 0;  // Sequential turn counter (001, 002, 003...)
  
  // Gemini Live API (managed by Node.js SDK via bridge)
  // No WebSocket code needed - handled by SDK in Node.js
  
  // ============================================================
  // UTILITY FUNCTIONS
  // ============================================================
  
  function log(level, message) {
    const prefix = '[arbor]';
    const args = Array.prototype.slice.call(arguments, 1);
    
    switch (level) {
      case 'debug':
        console.debug.apply(console, [prefix].concat(args));
        break;
      case 'warn':
        console.warn.apply(console, [prefix].concat(args));
        break;
      case 'error':
        console.error.apply(console, [prefix].concat(args));
        break;
      default:
        console.log.apply(console, [prefix].concat(args));
    }
    
    // Forward to Node.js if available
    if (window.__arborLog) {
      try {
        window.__arborLog(level, args.join(' '));
      } catch (e) {
        // Ignore
      }
    }
  }
  
  // ============================================================
  // AUTO-CLICK AUTOMATION
  // ============================================================
  
  // Track what we've already done to avoid repeating
  let passwordFilled = false;
  let languageSelected = false;
  let lastClickedButton = '';
  
  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && 
           style.visibility !== 'hidden' && 
           parseFloat(style.opacity || '1') > 0 &&
           rect.width > 0 && rect.height > 0;
  }
  
  function selectLanguage() {
    try {
      // Strategy 1: Native select dropdown
      const selects = document.querySelectorAll('select');
      for (let i = 0; i < selects.length; i++) {
        const sel = selects[i];
        if (!isVisible(sel)) continue;

        const label = (sel.getAttribute('aria-label') || sel.getAttribute('name') || sel.getAttribute('id') || '').toLowerCase();
        const parentText = sel.parentElement ? (sel.parentElement.innerText || '').toLowerCase() : '';

        if (label.includes('language') || label.includes('lang') || parentText.includes('language') || parentText.includes('preferred')) {
          const options = Array.from(sel.options);
          const englishOpt = options.find(function(o) {
            return o.text.toLowerCase().includes('english') || o.value.toLowerCase().includes('english');
          });

          sel.focus();
          sel.click();

          if (englishOpt) {
            sel.value = englishOpt.value;
            sel.selectedIndex = options.indexOf(englishOpt);
          } else if (options.length > 0) {
            sel.selectedIndex = 0;
          }

          sel.dispatchEvent(new Event('change', { bubbles: true }));
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.blur();

          log('info', 'Selected language from native dropdown: ' + (englishOpt ? englishOpt.text : 'first option'));
          return true;
        }
      }

      // Strategy 2: Custom dropdown - look for language selector buttons/divs
      // First try to find a very specific language dropdown by looking for small clickable elements
      const smallDropdowns = document.querySelectorAll('button, div[role="button"], [role="combobox"]');
      for (let j = 0; j < smallDropdowns.length; j++) {
        const trigger = smallDropdowns[j];
        if (!isVisible(trigger)) continue;

        const txt = (trigger.innerText || trigger.textContent || '').trim().toLowerCase();
        const ariaLabel = (trigger.getAttribute('aria-label') || '').toLowerCase();

        // Look for dropdown that shows "english" as current selection or has language in aria-label
        if ((txt === 'english' || txt === 'en' || ariaLabel.includes('language')) && txt.length < 30) {
          log('info', 'Found language dropdown button: "' + txt + '"');
          trigger.click();
          trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

          // Wait for options to appear, then click English
          setTimeout(function() {
            const opts = document.querySelectorAll('li, [role="option"], div[class*="option"], [class*="menu"] div, [class*="dropdown"] div, [class*="item"], [data-value]');
            log('info', 'Looking for English option among ' + opts.length + ' options');

            for (let k = 0; k < opts.length; k++) {
              const opt = opts[k];
              const optTxt = (opt.innerText || opt.textContent || '').trim().toLowerCase();

              // Only match if the text is short and specifically contains "english"
              // Avoid matching entire containers with lots of text
              if (optTxt.length < 50 &&
                  (optTxt === 'english' || optTxt === 'en' ||
                   (optTxt.includes('english') && !optTxt.includes('password') && !optTxt.includes('interview'))) &&
                  isVisible(opt)) {
                log('info', 'Clicking English option: "' + optTxt + '"');

                // Try multiple click methods to ensure it registers
                opt.focus();
                opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                opt.click();
                opt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                opt.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                opt.dispatchEvent(new Event('change', { bubbles: true }));
                opt.dispatchEvent(new Event('input', { bubbles: true }));

                // Try to find and update any hidden input or select that might store the value
                setTimeout(function() {
                  const hiddenInputs = document.querySelectorAll('input[type="hidden"], select');
                  for (let h = 0; h < hiddenInputs.length; h++) {
                    const inp = hiddenInputs[h];
                    const inpName = (inp.getAttribute('name') || '').toLowerCase();
                    if (inpName.includes('lang')) {
                      inp.value = 'en';
                      inp.dispatchEvent(new Event('change', { bubbles: true }));
                      log('info', 'Updated hidden language input');
                    }
                  }
                }, 100);

                languageSelected = true; // Mark as selected immediately
                log('info', 'Language selected successfully');
                return;
              }
            }

            log('warn', 'Could not find English option after opening dropdown');
          }, 800);

          // Don't mark as complete yet, wait for the setTimeout
          return false;
        }
      }

      // Fallback: broader search for language selector
      const dropdownTriggers = document.querySelectorAll('div, button, [role="button"], [role="combobox"], [role="listbox"]');
      for (let j = 0; j < dropdownTriggers.length; j++) {
        const trigger = dropdownTriggers[j];
        if (!isVisible(trigger)) continue;

        const txt = (trigger.innerText || trigger.textContent || '').trim().toLowerCase();
        const ariaLabel = (trigger.getAttribute('aria-label') || '').toLowerCase();
        const parent = trigger.parentElement;
        const parentTxt = parent ? (parent.innerText || parent.textContent || '').toLowerCase() : '';

        // Check if this looks like a language selector - improved detection
        const isLanguageSelector = (
          parentTxt.includes('language') ||
          ariaLabel.includes('language') ||
          txt.includes('language') ||
          (parent && parent.querySelector && parent.querySelector('[class*="language"]'))
        );

        const isTrigger = (
          txt.includes('select') ||
          txt.includes('choose') ||
          txt === '' ||
          (txt.includes('english') && txt.length < 30) ||
          trigger.tagName.toLowerCase() === 'button'
        );

        if (isLanguageSelector && isTrigger) {
          log('info', 'Found language selector container, clicking to open');
          trigger.click();
          trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

          // Wait longer for options to appear, then click English
          setTimeout(function() {
            const opts = document.querySelectorAll('li, [role="option"], div[class*="option"], [class*="menu"] div, [class*="dropdown"] div, [class*="item"], [data-value]');
            log('info', 'Looking for English option among ' + opts.length + ' options');

            for (let k = 0; k < opts.length; k++) {
              const opt = opts[k];
              const optTxt = (opt.innerText || opt.textContent || '').trim().toLowerCase();

              // Only match if the text is short and specifically contains "english"
              // Avoid matching entire containers with lots of text
              if (optTxt.length < 50 &&
                  (optTxt === 'english' || optTxt === 'en' ||
                   (optTxt.includes('english') && !optTxt.includes('password') && !optTxt.includes('interview'))) &&
                  isVisible(opt)) {
                log('info', 'Clicking English option: "' + optTxt + '"');

                // Try multiple click methods to ensure it registers
                opt.focus();
                opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                opt.click();
                opt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                opt.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                opt.dispatchEvent(new Event('change', { bubbles: true }));
                opt.dispatchEvent(new Event('input', { bubbles: true }));

                // Try to find and update any hidden input or select that might store the value
                setTimeout(function() {
                  const hiddenInputs = document.querySelectorAll('input[type="hidden"], select');
                  for (let h = 0; h < hiddenInputs.length; h++) {
                    const inp = hiddenInputs[h];
                    const inpName = (inp.getAttribute('name') || '').toLowerCase();
                    if (inpName.includes('lang')) {
                      inp.value = 'en';
                      inp.dispatchEvent(new Event('change', { bubbles: true }));
                      log('info', 'Updated hidden language input');
                    }
                  }
                }, 100);

                languageSelected = true; // Mark as selected immediately
                log('info', 'Language selected successfully');
                return;
              }
            }

            log('warn', 'Could not find English option after opening dropdown');
          }, 800);

          // Don't mark as complete yet, wait for the setTimeout
          return false;
        }
      }

      // Strategy 3: Radio buttons
      const radios = document.querySelectorAll('input[type="radio"]');
      for (let m = 0; m < radios.length; m++) {
        const radio = radios[m];
        const radioLabel = radio.labels && radio.labels[0] ? radio.labels[0].innerText : (radio.getAttribute('aria-label') || '');
        if (radioLabel.toLowerCase().includes('english')) {
          if (!radio.checked) {
            radio.click();
            log('info', 'Selected English radio button');
            return true;
          }
        }
      }

      return false;
    } catch (e) {
      log('error', 'Language selection error:', e.message);
      return false;
    }
  }
  
  function runAutoClick() {
    try {
      tickCounter++;
      
      // Fill password field if present and empty (only once)
      if (!passwordFilled) {
        const pwd = document.querySelector('input[type="password"]');
        if (pwd && !pwd.value && PASSWORD) {
          pwd.focus();
          pwd.value = PASSWORD;
          pwd.dispatchEvent(new Event('input', { bubbles: true }));
          pwd.dispatchEvent(new Event('change', { bubbles: true }));
          log('info', 'Filled password field');
          passwordFilled = true;
        }
      }
      
      // Select language (attempt for up to 10 seconds to ensure page is loaded)
      if (!languageSelected && tickCounter < 100) {
        if (selectLanguage()) {
          languageSelected = true;
        }
      }
      
      // Click progress buttons
      const buttonTexts = [
        'let\'s get started',
        'get started',
        'start voice interview',
        'start voice',
        'start interview',
        'voice interview',
        'continue',
        'proceed',
        'next',
        'skip',
        'begin',
        'start',
        'ok',
        'confirm',
        'submit'
      ];
      
      const buttons = document.querySelectorAll('button, [role="button"], a');
      for (let i = 0; i < buttons.length; i++) {
        const btn = buttons[i];
        const txt = (btn.innerText || btn.textContent || '').toLowerCase().trim();
        
        // Skip if we just clicked this button
        if (txt === lastClickedButton) continue;
        
        if (buttonTexts.some(function(t) { return txt.includes(t); })) {
          if (isVisible(btn)) {
            btn.click();
            lastClickedButton = txt;
            log('info', 'Clicked button: "' + txt.slice(0, 30) + '"');
            
            // Reset after a delay to allow clicking same button again if needed
            setTimeout(function() { lastClickedButton = ''; }, 3000);
            break;
          }
        }
      }
      
    } catch (e) {
      log('error', 'Auto-click error:', e.message);
    }
  }
  
  // ============================================================
  // AUDIO CAPTURE - Now handled by PulseAudio in Node.js!
  // ============================================================
  //
  // Audio capture is now done via `parec` in page-controller.js
  // which captures from virtual_speaker.monitor (whatever plays through speaker).
  // This simplifies the browser code - no more WebRTC interception needed.
  //
  // The flow is:
  //   Umi's voice → Browser plays via WebRTC → PulseAudio speaker
  //                                                    ↓
  //                            parec (Node.js) captures from speaker.monitor
  //                                                    ↓
  //                                          Gemini Live SDK
  //
  // This script only needs to:
  // 1. Handle UI automation (clicking buttons)
  // 2. Play Gemini responses via __arborPlayAudio
  // 3. Track conversation state for recordings

  function startAudioCapture() {
    // Audio capture is now handled by PulseAudio parec in Node.js
    // This function is kept for compatibility but does nothing
    log('info', '✓ Audio capture handled by PulseAudio (Node.js)');
    isCapturing = true;
  }

  function stopAudioCapture() {
    // Audio capture is handled by Node.js
    isCapturing = false;
    log('info', 'Audio capture stopped');
  }
  
  // ============================================================
  // AUDIO PLAYBACK (to virtual_speaker)
  // ============================================================
  
  // ============================================================
  // AUDIO PLAYBACK - Play through PulseAudio for REAL audio flow
  // TTS → PulseAudio Speaker → PulseAudio Mic → Interview
  // ============================================================
  
  function playAudioBase64(base64Data, sampleRate) {
    sampleRate = sampleRate || 24000;
    console.log('[arbor] playAudioBase64 called, queue length:', playbackQueue.length, 'isPlaying:', isPlayingTTS);

    // When first audio chunk arrives, save Umi's captured audio (starts the turn)
    if (playbackQueue.length === 0 && !isPlayingTTS && !window.__currentTurnNum) {
      saveUmiAudio();
    }

    // Accumulate response audio chunks for saving
    responseAudioChunks.push(base64Data);

    // Queue for sequential playback
    playbackQueue.push({ data: base64Data, rate: sampleRate });

    // ATOMIC: Only start if queue was empty BEFORE we added our chunk
    if (playbackQueue.length === 1 && !isPlayingTTS) {
      console.log('[arbor] Starting playNextFromQueue (queue was empty)...');
      isPlayingTTS = true;  // Set flag IMMEDIATELY to prevent race
      playNextFromQueue();
    } else {
      console.log('[arbor] Chunk queued (processor already running, queue:', playbackQueue.length, ')');
    }
  }
  
  async function playNextFromQueue() {
    console.log('[arbor] playNextFromQueue called, queue:', playbackQueue.length);
    
    if (playbackQueue.length === 0) {
      isPlayingTTS = false;

      // Save agent response audio with sequential naming: 001_agent.pcm
      if (responseAudioChunks.length > 0 && window.__currentTurnNum && window.__arborSaveAudioFile) {
        // Combine all response chunks
        const combinedBase64 = responseAudioChunks.join('');
        const turnNum = window.__currentTurnNum;

        // Save agent's response audio
        window.__arborSaveAudioFile(combinedBase64, `${turnNum}_agent.pcm`, 24000).catch(e => {
          log('warn', 'Failed to save agent audio:', e.message);
        });

        log('info', `Saved agent audio: ${turnNum}_agent.pcm`);

        // Clear response chunks
        responseAudioChunks = [];
        window.__currentTurnNum = null;
      }

      startCooldown();
      return;
    }
    
    isPlayingTTS = true;
    const item = playbackQueue.shift();
    
    try {
      // Check if Node.js bridge is available
      const hasNativeBridge = typeof window.__arborPlayAudio === 'function';
      console.log('[arbor] __arborPlayAudio function:', hasNativeBridge ? 'AVAILABLE' : 'NOT FOUND');
      
      if (hasNativeBridge) {
        console.log('[arbor] Calling paplay with data length:', item.data.length, 'rate:', item.rate);
        await window.__arborPlayAudio(item.data, item.rate);
        console.log('[arbor] paplay completed');
      } else {
        console.log('[arbor] Using browser fallback');
        await playViaBrowser(item.data, item.rate);
      }
    } catch (e) {
      console.error('[arbor] Playback error:', e.message);
    }
    
    // Continue with next chunk
    setTimeout(playNextFromQueue, 50);
  }
  
  async function playViaBrowser(base64Data, sampleRate) {
    if (!playbackContext) {
      playbackContext = new (window.AudioContext || window.webkitAudioContext)();
      log('info', '🔊 Browser AudioContext created');
    }
    
    // Decode base64 to raw bytes
    const binary = atob(base64Data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    
    // Convert Int16 PCM to Float32
    const pcm16 = new Int16Array(bytes.buffer);
    const float32 = new Float32Array(pcm16.length);
    for (let j = 0; j < pcm16.length; j++) {
      float32[j] = pcm16[j] / 32768.0;
    }
    
    // Create audio buffer
    const buffer = playbackContext.createBuffer(1, float32.length, sampleRate);
    buffer.getChannelData(0).set(float32);
    
    return new Promise(function(resolve) {
      const source = playbackContext.createBufferSource();
      source.buffer = buffer;
      
      const gain = playbackContext.createGain();
      gain.gain.value = 5.0;  // Boost volume
      
      source.connect(gain);
      gain.connect(playbackContext.destination);
      
      source.onended = resolve;
      source.start(0);
    });
  }
  
  // Expose for external calls
  window.__arborPlayTTS = playAudioBase64;

  // ============================================================
  // GEMINI LIVE API - Handled by SDK in Node.js
  // Audio flows through bridge functions:
  //   Browser → Node.js: __arborSendAudio()
  //   Node.js → Browser: __arborPlayTTS()
  // ============================================================

  /**
   * Save Umi's audio when a turn is complete
   * Called when response playback finishes or when turn completes
   */
  function saveUmiAudio() {
    if (capturedAudioChunks.length === 0 || !window.__arborSaveAudioFile) {
      return;
    }

    // Increment turn counter
    turnCounter++;
    const turnNum = String(turnCounter).padStart(3, '0');  // 001, 002, 003...

    // Combine all captured chunks
    const totalLength = capturedAudioChunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const combined = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of capturedAudioChunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }

    // Convert to base64
    let binary = '';
    const chunkSize = 8192;
    for (let i = 0; i < combined.length; i += chunkSize) {
      const chunk = combined.subarray(i, Math.min(i + chunkSize, combined.length));
      binary += String.fromCharCode.apply(null, chunk);
    }
    const base64 = btoa(binary);

    // Get sample rate from capture context or default
    const sampleRate = (captureContext && captureContext.sampleRate) ? captureContext.sampleRate : 48000;

    // Save Umi's question audio with sequential naming: 001_umi.pcm
    window.__arborSaveAudioFile(base64, `${turnNum}_umi.pcm`, sampleRate).catch(function(e) {
      log('warn', 'Failed to save Umi audio:', e.message);
    });

    log('info', `Saved Umi audio: ${turnNum}_umi.pcm`);

    // Clear captured chunks and store turn number for agent response
    capturedAudioChunks = [];
    window.__currentTurnNum = turnNum;
  }

  // Expose saveUmiAudio for external calls (can be triggered from Node.js)
  window.__arborSaveUmiAudio = saveUmiAudio;

  // NOTE: sendAudioToLLM is no longer needed - audio capture is handled by PulseAudio parec in Node.js
  // The parec process captures from virtual_speaker.monitor and sends directly to Gemini SDK

  function generateResponse(question) {
    if (isWaitingForResponse) return;

    isWaitingForResponse = true;

    log('info', '🤔 Generating response for:', question.slice(0, 80));

    // Log LLM event with full question
    if (window.__arborConversationLog) {
      window.__arborConversationLog('llm', 'Generating response', question).catch(() => {});
    }

    // SDK-based approach: Audio has already been sent via __arborSendAudio
    // Gemini Live API processes audio natively and will return audio response
    // which comes back through the onAudioReceived callback in Node.js
    // and gets played via __arborPlayTTS

    log('info', '[GeminiLive] Audio sent to SDK, waiting for response...');

    // Response will come through the audio callback from SDK
    // No need to send text - already processed audio natively
  }
  
  function startCooldown() {
    // Prevent multiple cooldown calls
    if (isInCooldown) {
      log('debug', 'Cooldown already in progress, skipping...');
      return;
    }

    log('debug', 'Starting cooldown...');
    isInCooldown = true;

    // Log BOT cooldown event
    if (window.__arborConversationLog) {
      window.__arborConversationLog('bot', 'Response complete, starting cooldown').catch(() => {});
    }
    
    if (cooldownTimer) clearTimeout(cooldownTimer);
    
    cooldownTimer = setTimeout(function() {
      isPlayingTTS = false;
      isWaitingForResponse = false;
      isInCooldown = false;
      hasAskedToRepeat = false;  // Reset repeat flag after cooldown

      // Check if we received transcripts during cooldown
      const bufferedQuestion = transcriptBuffer.trim();
      if (bufferedQuestion.length > 0) {
        log('info', '✓ Ready for next question (question received during cooldown, starting timer)');

        // Clear last question to allow processing this new one
        lastQuestion = '';

        // Start response delay timer for the buffered question
        if (responseTimer) clearTimeout(responseTimer);
        responseTimer = setTimeout(function() {
          const question = transcriptBuffer.trim();
          if (question.length > 0) {
            log('info', '⏱️ Processing question received during cooldown...');

            // Check if this is the same question as before
            if (isSameQuestion(question, lastQuestion)) {
              log('info', '🔄 Same question detected, asking to repeat...');
              askToRepeatQuestion();
            } else {
              // New question - store it and generate response
              lastQuestion = question;
              generateResponse(question);
            }

            transcriptBuffer = '';
          }
        }, RESPONSE_DELAY_MS);
      } else {
        // No buffered question, just clear and wait
        transcriptBuffer = '';
        lastQuestion = '';
        log('info', '✓ Ready for next question');

        // Log BOT ready event
        if (window.__arborConversationLog) {
          window.__arborConversationLog('bot', 'Ready for next question').catch(() => {});
        }

        // Start monitoring for Umi's response - if no audio in 10 seconds, prompt Umi
        lastTranscriptionTime = Date.now();
        startNoAudioCheck();
      }
    }, COOLDOWN_MS);
  }
  
  /**
   * Start monitoring if agent doesn't hear anything after 10 seconds
   * If no transcription is received, ask Umi to repeat
   */
  function startNoAudioCheck() {
    // Don't start if we already asked to repeat (prevent loop)
    if (hasAskedToRepeat) {
      log('debug', 'Skipping no-audio check - already asked to repeat');
      return;
    }

    // Clear any existing timer
    if (noAudioTimer) {
      clearTimeout(noAudioTimer);
    }

    // Set timer for 10 seconds
    noAudioTimer = setTimeout(function() {
      // Check if we've heard anything since the check started
      const timeSinceLastTranscription = Date.now() - (lastTranscriptionTime || 0);

      // If no transcription in the last 10 seconds, ask Umi to repeat
      // Only ask once per conversation turn (hasAskedToRepeat flag prevents loop)
      if (timeSinceLastTranscription >= 10000 && !isPlayingTTS && !isWaitingForResponse && !hasAskedToRepeat) {
        log('info', '🔇 No audio heard for 10 seconds, asking Umi to repeat...');
        askUmiToRepeat();
      }

      // Reset timer for next check
      noAudioTimer = null;
    }, 10000);
  }
  
  /**
   * Check if two questions are the same (simple similarity check)
   * @param {string} question1 - First question
   * @param {string} question2 - Second question
   * @returns {boolean} True if questions are similar
   */
  function isSameQuestion(question1, question2) {
    if (!question1 || !question2) return false;
    if (question1.length < 10 || question2.length < 10) return false;
    
    // Normalize: lowercase, remove extra spaces, remove punctuation
    const normalize = (str) => {
      // Remove common prefixes like "here's the question one more time", "here's the first question", etc.
      let normalized = str.toLowerCase();
      // Remove prefixes - simplified regex to avoid linter issues
      const prefixPattern1 = /^here'?s?\s+(the\s+)?(question\s+)?(one\s+more\s+time|first\s+question|next\s+question)[\s.]*/i;
      const prefixPattern2 = /^(let'?s?\s+)?(go\s+back\s+to\s+)?(the\s+)?(question|first\s+question)[\s.]*/i;
      normalized = normalized.replace(prefixPattern1, '');
      normalized = normalized.replace(prefixPattern2, '');
      // Remove punctuation and normalize spaces
      normalized = normalized.replace(/[^\w\s]/g, ' ');
      normalized = normalized.replace(/\s+/g, ' ');
      return normalized.trim();
    };
    
    const q1 = normalize(question1);
    const q2 = normalize(question2);
    
    // Check if they're very similar (80% word overlap or exact match)
    if (q1 === q2) return true;
    
    // Word-based similarity
    const words1 = q1.split(' ').filter(w => w.length > 2);  // Ignore short words
    const words2 = q2.split(' ').filter(w => w.length > 2);
    
    if (words1.length === 0 || words2.length === 0) return false;
    
    const commonWords = words1.filter(w => words2.includes(w));
    const similarity = commonWords.length / Math.max(words1.length, words2.length);
    
    return similarity >= 0.6;  // 60% word overlap = same question (lowered threshold)
  }
  
  /**
   * Ask Umi to repeat the question (when question hasn't changed)
   * Uses SDK bridge to send text for TTS
   */
  function askToRepeatQuestion() {
    if (!window.__arborSendText) {
      log('warn', 'Text bridge not available, cannot ask to repeat');
      return;
    }

    if (isPlayingTTS || isWaitingForResponse) {
      log('debug', 'Skipping repeat request - already speaking or waiting');
      return;
    }

    const repeatMessage = "Can you repeat the question please?";

    log('info', '🔄 Asking to repeat question:', repeatMessage);

    isWaitingForResponse = true;

    // Send text to SDK for TTS response
    window.__arborSendText(repeatMessage).catch(function(e) {
      log('error', 'Failed to send repeat request:', e.message);
      isWaitingForResponse = false;
    });
  }

  /**
   * Ask Umi to repeat (when no audio heard for 15 seconds)
   * Uses SDK bridge to send text for TTS
   */
  function askUmiToRepeat() {
    if (!window.__arborSendText) {
      log('warn', 'Text bridge not available, cannot ask Umi to repeat');
      return;
    }

    // Don't ask if we're already playing TTS or waiting for response
    if (isPlayingTTS || isWaitingForResponse) {
      log('debug', 'Skipping repeat request - already speaking or waiting');
      return;
    }

    // Prevent asking multiple times (flag will be reset after cooldown)
    if (hasAskedToRepeat) {
      log('debug', 'Already asked to repeat, skipping...');
      return;
    }

    const repeatMessage = "Hey Umi, could you please ask the question again?";

    log('info', '🎤 Asking Umi to repeat:', repeatMessage);

    // Mark that we've asked to repeat (prevents loop)
    hasAskedToRepeat = true;

    // Send text to SDK for TTS response
    window.__arborSendText(repeatMessage).catch(function(e) {
      log('error', 'Failed to send repeat request:', e.message);
    });

    // Mark that we're waiting for response (so we don't ask again immediately)
    isWaitingForResponse = true;

    // After asking, wait longer before checking again (30 seconds)
    // This gives Umi time to respond without triggering another loop
    setTimeout(function() {
      isWaitingForResponse = false;
      lastTranscriptionTime = Date.now();
      // Don't restart no-audio check here - it will restart after cooldown
      // This prevents the loop
    }, 5000);
  }
  
  // ============================================================
  // WEBRTC AUDIO ROUTING - Force remote tracks to play through speaker
  // ============================================================

  function setupWebRTCAudioRouting() {
    log('info', '[WebRTC] Setting up audio routing to capture remote tracks...');

    // Create audio context for routing remote tracks
    const audioContext = new (window.AudioContext || window.webkitAudioContext)();
    const destination = audioContext.destination;

    // Intercept RTCPeerConnection to capture remote audio tracks
    const originalRTCPeerConnection = window.RTCPeerConnection;

    window.RTCPeerConnection = function(config) {
      const pc = new originalRTCPeerConnection(config);

      // Listen for remote tracks
      pc.addEventListener('track', function(event) {
        log('info', '[WebRTC] Remote track received:', event.track.kind, 'id:', event.track.id);

        if (event.track.kind === 'audio') {
          log('info', '[WebRTC] Routing remote AUDIO track to speaker...');

          // Create MediaStream from the track
          const remoteStream = new MediaStream([event.track]);

          // Method 1: Create hidden audio element and play (for user to hear if needed)
          const audioElement = document.createElement('audio');
          audioElement.srcObject = remoteStream;
          audioElement.autoplay = true;
          audioElement.volume = 1.0;
          audioElement.style.display = 'none';
          document.body.appendChild(audioElement);

          // Play the audio
          audioElement.play().then(function() {
            log('info', '[WebRTC] ✓ Remote audio playing through speaker (audio element)');
          }).catch(function(err) {
            log('error', '[WebRTC] Failed to play audio element:', err.message);
          });

          // Method 2: Route through Web Audio API AND create a ScriptProcessor to capture
          try {
            const source = audioContext.createMediaStreamSource(remoteStream);
            const gainNode = audioContext.createGain();
            gainNode.gain.value = 1.0;

            // Create script processor to capture raw audio data
            const bufferSize = 16384;  // Large buffer for efficient processing
            const processor = audioContext.createScriptProcessor(bufferSize, 1, 1);

            let audioChunkBuffer = [];
            const SEND_INTERVAL_MS = 500;  // Send every 500ms
            const TARGET_SAMPLE_RATE = 16000;  // Must match Gemini's expected rate
            const SAMPLES_PER_SEND = (TARGET_SAMPLE_RATE * SEND_INTERVAL_MS) / 1000;

            processor.onaudioprocess = function(e) {
              const inputData = e.inputBuffer.getChannelData(0);

              // Resample from audioContext.sampleRate to 16kHz
              const sourceSampleRate = audioContext.sampleRate;
              const ratio = sourceSampleRate / TARGET_SAMPLE_RATE;

              // Simple linear interpolation resampling
              for (let i = 0; i < inputData.length; i += ratio) {
                const index = Math.floor(i);
                if (index < inputData.length) {
                  audioChunkBuffer.push(inputData[index]);
                }
              }

              // Send to Node.js when we have enough samples (at 16kHz rate)
              while (audioChunkBuffer.length >= SAMPLES_PER_SEND) {
                const chunk = audioChunkBuffer.splice(0, SAMPLES_PER_SEND);

                // Convert Float32 to Int16 PCM
                const pcm16 = new Int16Array(chunk.length);
                for (let j = 0; j < chunk.length; j++) {
                  const s = Math.max(-1, Math.min(1, chunk[j]));
                  pcm16[j] = s < 0 ? s * 0x8000 : s * 0x7FFF;
                }

                // Convert to base64
                const bytes = new Uint8Array(pcm16.buffer);
                let binary = '';
                for (let k = 0; k < bytes.length; k++) {
                  binary += String.fromCharCode(bytes[k]);
                }
                const base64 = btoa(binary);

                // Send to Node.js (which will forward to Gemini) - use TARGET_SAMPLE_RATE not audioContext.sampleRate!
                if (window.__arborCaptureRemoteAudio) {
                  window.__arborCaptureRemoteAudio(base64, TARGET_SAMPLE_RATE);
                }
              }
            };

            // Connect: source -> gain -> processor -> destination
            source.connect(gainNode);
            gainNode.connect(processor);
            processor.connect(destination);

            log('info', '[WebRTC] ✓ Remote audio routed through Web Audio API with capture');
          } catch (err) {
            log('warn', '[WebRTC] Could not route through Web Audio API:', err.message);
          }
        }
      });

      return pc;
    };

    // Copy static properties
    Object.setPrototypeOf(window.RTCPeerConnection, originalRTCPeerConnection);
    window.RTCPeerConnection.prototype = originalRTCPeerConnection.prototype;

    log('info', '[WebRTC] ✓ Audio routing interceptor installed');
  }

  // ============================================================
  // INTERVIEW END DETECTION
  // ============================================================

  let interviewEnded = false;
  let endDetectionStarted = false;

  function detectInterviewEnd() {
    if (interviewEnded) return;

    try {
      // Method 1: Check for thank-you text in page body
      const bodyText = (document.body.innerText || '').toLowerCase();
      const hasThankYouText = (
        (bodyText.includes('thank you') && bodyText.includes('interview')) ||
        bodyText.includes('interview complete') ||
        bodyText.includes('that concludes')
      );

      // Method 2: Check for thank-you heading elements
      const headings = document.querySelectorAll('h1, h2, h3, [class*="title"], [class*="heading"]');
      let hasThankYouHeading = false;
      for (let i = 0; i < headings.length; i++) {
        const txt = (headings[i].innerText || '').toLowerCase();
        if (txt.includes('thank you') || txt.includes('complete')) {
          hasThankYouHeading = true;
          break;
        }
      }

      // Method 3: Check URL for end indicators
      const url = window.location.href.toLowerCase();
      const urlIndicatesEnd = url.includes('thank') || url.includes('complete') || url.includes('finished');

      // Method 4: Check for exit/done buttons that appear at end
      const buttons = document.querySelectorAll('button, [role="button"]');
      let hasExitButton = false;
      for (let j = 0; j < buttons.length; j++) {
        const btnText = (buttons[j].innerText || '').toLowerCase().trim();
        if (btnText === 'exit interview' || btnText === 'done' || btnText === 'close interview') {
          if (isVisible(buttons[j])) {
            hasExitButton = true;
            break;
          }
        }
      }

      // Method 5: Check for specific class names indicating end screen
      const endScreenElements = document.querySelectorAll(
        '[class*="thank-you"], [class*="thankyou"], [class*="complete"], [data-step="thank-you"], [data-testid*="thank"]'
      );
      const hasEndScreenElement = endScreenElements.length > 0;

      // Trigger if any detection method finds end
      if (hasThankYouText || hasThankYouHeading || urlIndicatesEnd || hasEndScreenElement) {
        interviewEnded = true;
        log('info', '🏁 Interview completed detected!');
        log('info', '   Detection: text=' + hasThankYouText + ', heading=' + hasThankYouHeading +
                    ', url=' + urlIndicatesEnd + ', element=' + hasEndScreenElement);

        // Wait for final audio to flush before signaling shutdown
        log('info', '   Waiting 5 seconds for final recordings to save...');
        setTimeout(function() {
          log('info', '   Signaling Node.js to shutdown and generate report...');
          if (window.__arborInterviewEnded) {
            window.__arborInterviewEnded();
          } else {
            log('warn', '   __arborInterviewEnded bridge not available');
          }
        }, 5000);
      }
    } catch (e) {
      log('error', 'Error in interview end detection:', e.message);
    }
  }

  function startEndDetection() {
    if (endDetectionStarted) return;
    endDetectionStarted = true;

    // Start checking for interview end every 2 seconds
    // Only start after 30 seconds to avoid false positives during setup
    setTimeout(function() {
      log('info', '[EndDetection] Starting interview end monitoring...');
      setInterval(detectInterviewEnd, 2000);
    }, 30000);
  }

  // ============================================================
  // INITIALIZATION
  // ============================================================

  function init() {
    if (isInitialized) return;
    isInitialized = true;

    log('info', '=== Interview Bot Automation ===');

    // Set up WebRTC audio routing FIRST (before LiveKit connects)
    setupWebRTCAudioRouting();

    // Start auto-click automation
    setInterval(runAutoClick, AUTO_CLICK_INTERVAL_MS);
    log('info', 'Auto-click automation started');

    // Start audio capture after a delay
    setTimeout(function() {
      startAudioCapture();
      // connectGemini();  // DISABLED - Using SDK in Node.js instead
      log('info', '[GeminiLive] Using SDK-based Live API (audio bridge ready)');
    }, 5000);

    // Start interview end detection
    startEndDetection();

    log('info', '✓ Automation initialized');
  }
  
  // Start initialization
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
  
})();

