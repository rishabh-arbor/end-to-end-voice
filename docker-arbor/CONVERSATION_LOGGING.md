# Conversation Logging System

This document describes the conversation logging system that saves structured logs of interview sessions.

## Overview

The logging system captures all events in the conversation flow and saves them to files in the `logs/` directory with clear categorization:

- **[UMI]** - Interviewer's questions and statements
- **[STT]** - Speech-to-Text transcription events
- **[LLM]** - Language model processing events
- **[TTS]** - Text-to-Speech generation events
- **[BOT]** - Bot state changes and responses

## Log File Format

Each interview session creates a log file named: `conversation-YYYY-MM-DDTHH-MM-SS-mmmZ.log`

### Example Log Output

```
================================================================================
INTERVIEW SESSION LOG
Session ID: 2026-01-11T12-30-45-123Z
Started: 1/11/2026, 12:30:45 PM
================================================================================

Format:
  [UMI] - Interviewer questions/statements
  [STT] - Speech-to-Text transcription events
  [LLM] - Language model processing events
  [TTS] - Text-to-Speech generation events
  [BOT] - Bot state changes and responses

================================================================================

[00:05] [STT]   Transcript received: Hey
[00:05] [STT]   Transcript received: there
[00:06] [STT]   Transcript received: , I'm
[00:06] [STT]   Transcript received: Umi
[00:18] [BOT]   Question received, generating response
[00:18] [LLM]   Generating response: Hey there, I'm Umi. Thanks for...
[00:20] [TTS]   Playing response audio
[00:25] [BOT]   Response complete, starting cooldown
[00:40] [BOT]   Ready for next question

================================================================================
SESSION ENDED
Ended: 1/11/2026, 1:05:30 PM
Duration: 34m 45s
================================================================================
```

## Architecture

### 1. ConversationLogger Class
Location: `src/utils/conversation-logger.js`

Main logging class that handles:
- Session management (start/end)
- Timestamp tracking (relative to session start)
- File I/O operations
- Log formatting

### 2. Bridge Function
Location: `src/browser/page-controller.js`

Exposes `__arborConversationLog()` function to the browser context:
- Receives log events from injected script
- Routes them to appropriate logger methods
- Handles errors gracefully

### 3. Integration Points
Location: `src/index.js`

- Initializes ConversationLogger on startup
- Passes logger instance to page controller
- Ensures cleanup on shutdown

### 4. Logging Calls
Location: `scripts/injected-automation.js`

Currently implemented:
- STT transcript received (line ~849)

## Usage

### Viewing Logs

Logs are saved to `./logs/` directory:

```bash
# List all conversation logs
ls -lh logs/

# View a specific log
cat logs/conversation-2026-01-11T12-30-45-123Z.log

# Monitor logs in real-time
tail -f logs/conversation-*.log
```

### Adding New Log Points

To add logging to the injected script:

```javascript
// Log UMI message
if (window.__arborConversationLog) {
  window.__arborConversationLog('umi', 'Question text here', true).catch(() => {});
}

// Log STT event
if (window.__arborConversationLog) {
  window.__arborConversationLog('stt', 'Event name', 'details').catch(() => {});
}

// Log LLM event
if (window.__arborConversationLog) {
  window.__arborConversationLog('llm', 'Generating response', 'question').catch(() => {});
}

// Log TTS event
if (window.__arborConversationLog) {
  window.__arborConversationLog('tts', 'Playing audio').catch(() => {});
}

// Log BOT event
if (window.__arborConversationLog) {
  window.__arborConversationLog('bot', 'State change', 'details').catch(() => {});
}

// Add separator
if (window.__arborConversationLog) {
  window.__arborConversationLog('separator', 'Label').catch(() => {});
}
```

## Future Enhancements

Additional logging points to add in `injected-automation.js`:

1. **Complete question received** (line ~879)
2. **Response generation start** (line ~1004)
3. **TTS playback start** (line ~803)
4. **Cooldown start** (line ~1050)
5. **Ready for next question** (line ~1064, ~1093)

See `scripts/conversation-logging-snippet.js` for code snippets.

## Log Retention

- Logs persist between container restarts if volume is mounted
- To mount logs directory in docker-compose.yml:

```yaml
volumes:
  - ./logs:/app/logs
```

## Audio Files

In addition to conversation logs, audio files are automatically saved to the `recordings/` directory in the project root:

### Captured Audio Files
- **`captured_audio_<timestamp>.pcm`** - Raw audio captured from Umi (interviewer's question)
- **`converted_audio_<timestamp>.pcm`** - Converted audio (same as captured, for processing reference)
- **Format**: PCM 16-bit signed little-endian, mono
- **Sample Rate**: Variable (typically 48kHz from browser capture context)

### Response Audio Files
- **`response_audio_<timestamp>.pcm`** - TTS audio sent to Umi (agent's response)
- **Format**: PCM 16-bit signed little-endian, mono
- **Sample Rate**: 24kHz (Gemini TTS output)

### Accessing Audio Files

Audio files are saved to `./recordings/` in your project directory:

```bash
# List all audio files
ls -lh recordings/

# View most recent files
ls -lt recordings/ | head -10
```

### Playing Audio Files

To listen to the audio files, convert them to WAV format:

```bash
# Convert captured audio (48kHz)
ffmpeg -f s16le -ar 48000 -ac 1 -i recordings/captured_audio_1234567890.pcm captured_audio.wav

# Convert response audio (24kHz)
ffmpeg -f s16le -ar 24000 -ac 1 -i recordings/response_audio_1234567890.pcm response_audio.wav
```

Or use SoX:

```bash
# Convert captured audio
sox -r 48000 -e signed -b 16 -c 1 recordings/captured_audio_1234567890.pcm captured_audio.wav

# Convert response audio
sox -r 24000 -e signed -b 16 -c 1 recordings/response_audio_1234567890.pcm response_audio.wav
```

## Benefits

1. **Debug conversation flow**: See exact sequence of events with LLM responses
2. **Analyze timing issues**: Timestamps show delays and gaps
3. **Track question completion**: See if questions are cut off
4. **Monitor STT accuracy**: Compare transcripts with expectations
5. **Audit interviews**: Review complete conversation history with actual text responses
6. **Audio verification**: Listen to actual audio sent/received for debugging
7. **LLM response analysis**: See the exact text generated by the LLM before TTS