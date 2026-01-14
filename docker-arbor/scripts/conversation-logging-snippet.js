/**
 * Conversation Logging Snippet
 *
 * Add this code to inject logging calls in injected-automation.js
 *
 * Add these calls at the appropriate locations:
 */

// 1. After STT transcript received (line ~845):
if (window.__arborConversationLog) {
  window.__arborConversationLog('umi', text, false).catch(e => {});
}

// 2. After complete question received (line ~874):
if (window.__arborConversationLog) {
  window.__arborConversationLog('umi', question, true).catch(e => {});
  window.__arborConversationLog('bot', 'Question received, generating response').catch(e => {});
}

// 3. When generating response (line ~1000):
if (window.__arborConversationLog) {
  window.__arborConversationLog('llm', 'Generating response', question.slice(0, 100)).catch(e => {});
}

// 4. When TTS starts playing (line ~803):
if (window.__arborConversationLog) {
  window.__arborConversationLog('tts', 'Playing response audio').catch(e => {});
}

// 5. When cooldown starts (line ~1045):
if (window.__arborConversationLog) {
  window.__arborConversationLog('bot', 'Response complete, starting cooldown').catch(e => {});
}

// 6. When ready for next question (line ~1056):
if (window.__arborConversationLog) {
  window.__arborConversationLog('bot', 'Ready for next question').catch(e => {});
}