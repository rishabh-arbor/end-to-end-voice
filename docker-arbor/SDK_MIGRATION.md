# Gemini Live API SDK Migration

## Overview

This document explains the migration from raw WebSocket code to the official `@google/genai` SDK for Gemini Live API.

## What Changed

### Before (Raw WebSocket):
- Browser injected script manually created WebSocket connections
- Two separate connections: one for STT, one for TTS
- Raw WebSocket message handling
- Model: `gemini-2.0-flash-exp` (deprecated March 3, 2026)

### After (SDK):
- Node.js manages Live API connection using `@google/genai` SDK
- Single bidirectional audio-to-audio session
- Browser bridges audio to Node.js via exposed functions
- Model: `gemini-2.5-flash-native-audio-preview-12-2025` (stable, GA)

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│ Browser (injected-automation.js)                                 │
│  - Captures audio from virtual_mic                              │
│  - Sends via __arborSendAudio() bridge                          │
│  - Receives audio via __arborPlayTTS() callback                 │
└────────────────┬────────────────────────────────────────────────┘
                 │ Bridge Functions (page.exposeFunction)
┌────────────────▼────────────────────────────────────────────────┐
│ Node.js (page-controller.js)                                    │
│  - Initializes GeminiLiveSession                                │
│  - Forwards audio: Browser → SDK                                │
│  - Forwards responses: SDK → Browser                            │
└────────────────┬────────────────────────────────────────────────┘
                 │ @google/genai SDK
┌────────────────▼────────────────────────────────────────────────┐
│ Gemini Live API (gemini-live-session.js)                        │
│  - Model: gemini-2.5-flash-native-audio-preview-12-2025        │
│  - Audio Input: 16kHz PCM mono                                  │
│  - Audio Output: 24kHz PCM mono                                 │
│  - Native audio-to-audio processing (no STT/TTS split)          │
└─────────────────────────────────────────────────────────────────┘
```

## Key Files

### 1. `package.json`
```json
{
  "dependencies": {
    "@google/genai": "^1.35.0",  // NEW: Official SDK
    "puppeteer-core": "^21.6.1",
    "ws": "^8.14.2"
  }
}
```

### 2. `src/llm/gemini-live-session.js` (NEW)
- SDK-based Gemini Live API handler
- Clean separation of concerns
- Easy model swapping: just update `GEMINI_LIVE_MODEL` constant
- Handles audio input/output, transcripts, errors

### 3. `src/browser/page-controller.js` (UPDATED)
- Initializes `GeminiLiveSession` with API key
- Sets up audio bridges:
  - `__arborSendAudio`: Browser → Gemini
  - `onAudioReceived`: Gemini → Browser playback
- Manages session lifecycle

### 4. `scripts/injected-automation.js` (NEEDS UPDATE)
- Remove `connectSTT()` and `connectTTS()` functions
- Remove WebSocket connection code
- Audio capture logic stays the same
- Uses `__arborSendAudio()` bridge (already in place)

## Installation

```bash
# Install new dependency
npm install

# Rebuild Docker image
docker-compose build

# Start
docker-compose up
```

## How to Swap Models in the Future

Just edit **one line** in `src/llm/gemini-live-session.js`:

```javascript
// Change this constant to use a different model
const GEMINI_LIVE_MODEL = 'gemini-2.5-flash-native-audio-preview-12-2025';

// For example, to use a future model:
// const GEMINI_LIVE_MODEL = 'gemini-3.0-flash-audio';
```

That's it! No WebSocket URL changes, no setup message changes - the SDK handles everything.

## Benefits

### 1. Official SDK Support
- ✅ Maintained by Google
- ✅ Automatic updates for new features
- ✅ Better error handling
- ✅ Proper TypeScript types

### 2. Simplified Code
- ❌ No raw WebSocket management
- ❌ No manual JSON message construction
- ❌ No connection state tracking
- ✅ Clean, declarative API

### 3. Future-Proof
- Easy model upgrades (one line change)
- SDK handles protocol changes
- Backward compatible updates

### 4. Better Architecture
- Node.js handles AI logic
- Browser handles UI/audio only
- Clear separation of concerns
- Easier testing and debugging

## Audio Flow

### Capture (Umi → Agent):
1. Browser captures audio from `virtual_mic` (48kHz PCM)
2. Audio worklet processes chunks
3. `__arborSendAudio(base64Audio, 48000)` sends to Node.js
4. Node.js: `geminiSession.sendAudio(base64Audio, 48000)`
5. SDK converts to 16kHz and sends to Gemini
6. Gemini processes audio natively (no STT intermediary)

### Response (Agent → Umi):
1. Gemini generates audio response (24kHz PCM)
2. SDK receives audio data
3. `onAudioReceived(audioData, 24000)` callback triggered
4. Node.js calls browser: `window.__arborPlayTTS(audioData, 24000)`
5. Browser plays through `virtual_speaker`
6. Umi hears the response

## Current Status

### ✅ Completed:
1. Added `@google/genai` to package.json
2. Created `src/llm/gemini-live-session.js` SDK handler
3. Updated `src/browser/page-controller.js` to use SDK
4. Bridge functions in place (`__arborSendAudio`, `__arborPlayTTS`)

### ⚠️ TODO:
1. **Update `scripts/injected-automation.js`**:
   - Remove lines 787-970 (WebSocket connection functions)
   - Remove `connectSTT()`, `connectTTS()`, `connectGemini()`
   - Keep audio capture/playback logic
   - Audio already flows through bridge functions

2. **Test the implementation**:
   ```bash
   docker-compose up --build
   ```

3. **Verify logs show**:
   ```
   [GeminiLive] Initializing Live API session with SDK...
   [GeminiLive] ✓ Connected using model: gemini-2.5-flash-native-audio-preview-12-2025
   ```

## Troubleshooting

### If connection fails:
- Check API key is valid
- Verify `@google/genai` is installed: `npm list @google/genai`
- Check Node.js version ≥ 18

### If audio doesn't flow:
- Check browser console for bridge function errors
- Verify `__arborSendAudio` is being called
- Check Node.js logs for SDK errors

### If model not found:
- Model name might have changed
- Check latest model at: https://ai.google.dev/gemini-api/docs/models

## References

- [Google Gen AI SDK (@google/genai)](https://www.npmjs.com/package/@google/genai)
- [Live API Documentation](https://ai.google.dev/gemini-api/docs/live)
- [Live API Guide](https://ai.google.dev/gemini-api/docs/live-guide)
- [Migrate to Google GenAI SDK](https://ai.google.dev/gemini-api/docs/migrate)

## Summary

You now have:
1. ✅ SDK-based architecture (not raw WebSocket)
2. ✅ Stable Gemini 2.5 Flash model (not deprecated 2.0)
3. ✅ Easy model swapping (one line change)
4. ✅ Native audio-to-audio (no STT/TTS split)

**Next step**: Remove the old WebSocket code from `injected-automation.js` and test!