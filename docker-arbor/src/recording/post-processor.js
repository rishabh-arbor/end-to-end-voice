/**
 * Post-Processor for Interview Recordings
 *
 * Reads saved PCM files from recordings/, transcribes them,
 * and generates a clean interview report.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

class InterviewProcessor {
  constructor(recordingsDir = './recordings') {
    this.recordingsDir = recordingsDir;
    this.umiSampleRate = 16000;  // Umi audio is captured at 16kHz
    this.botSampleRate = 24000;  // Bot audio from Gemini is 24kHz
  }

  /**
   * Process all recordings and generate report
   */
  async process() {
    console.log(`\n${'='.repeat(60)}`);
    console.log(`Processing recordings from: ${this.recordingsDir}`);
    console.log('='.repeat(60));

    // 1. Find all PCM files
    const files = this.findRecordings();
    console.log(`Found ${files.length} recording pairs`);

    if (files.length === 0) {
      console.log('No recordings found!');
      return null;
    }

    // 2. Transcribe each file
    const segments = [];
    for (const file of files) {
      console.log(`\nProcessing turn ${file.turn}...`);

      // Transcribe Umi
      if (file.umi) {
        const umiTranscript = await this.transcribeFile(file.umi, this.umiSampleRate);
        segments.push({
          turn: file.turn,
          speaker: 'Umi',
          filename: file.umi,
          transcript: umiTranscript,
          durationMs: this.getAudioDuration(file.umi, this.umiSampleRate)
        });
      }

      // Transcribe Bot
      if (file.bot) {
        const botTranscript = await this.transcribeFile(file.bot, this.botSampleRate);
        segments.push({
          turn: file.turn,
          speaker: 'Bot',
          filename: file.bot,
          transcript: botTranscript,
          durationMs: this.getAudioDuration(file.bot, this.botSampleRate)
        });
      }
    }

    // 3. Build conversation from segments
    const conversation = this.buildConversation(segments);

    // 4. Calculate metrics
    const metrics = this.calculateMetrics(conversation);

    // 5. Generate report
    const report = {
      reportVersion: '2.0.0',
      generatedAt: new Date().toISOString(),
      processedFrom: this.recordingsDir,
      session: {
        totalTurns: conversation.length,
        totalSegments: segments.length
      },
      completion: this.detectCompletion(conversation),
      timing: metrics.timing,
      conversation: conversation,
      turns: metrics.turns
    };

    return report;
  }

  /**
   * Find all recording pairs in the directory
   */
  findRecordings() {
    const files = fs.readdirSync(this.recordingsDir)
      .filter(f => f.endsWith('.pcm') && !f.includes('mp3'));

    // Group by turn number
    const turns = new Map();

    for (const file of files) {
      const match = file.match(/^(\d+)_(umi|agent)\.pcm$/);
      if (match) {
        const turnNum = parseInt(match[1], 10);
        const type = match[2];

        if (!turns.has(turnNum)) {
          turns.set(turnNum, { turn: turnNum });
        }

        const fullPath = path.join(this.recordingsDir, file);
        if (type === 'umi') {
          turns.get(turnNum).umi = fullPath;
        } else {
          turns.get(turnNum).bot = fullPath;
        }
      }
    }

    // Sort by turn number
    return Array.from(turns.values()).sort((a, b) => a.turn - b.turn);
  }

  /**
   * Get audio duration from file size
   */
  getAudioDuration(filepath, sampleRate) {
    const stats = fs.statSync(filepath);
    const bytes = stats.size;
    // PCM 16-bit mono: bytes / (sampleRate * 2) = seconds
    return Math.round((bytes / (sampleRate * 2)) * 1000);
  }

  /**
   * Transcribe a PCM file using Whisper
   */
  async transcribeFile(pcmPath, sampleRate) {
    const wavPath = pcmPath.replace('.pcm', '_temp.wav');

    try {
      // Convert PCM to WAV
      execSync(
        `ffmpeg -y -f s16le -ar ${sampleRate} -ac 1 -i "${pcmPath}" "${wavPath}" 2>/dev/null`,
        { stdio: 'pipe' }
      );

      // Transcribe with Whisper
      execSync(
        `whisper "${wavPath}" --model base --language en --output_format txt --output_dir "${path.dirname(pcmPath)}" 2>/dev/null`,
        { encoding: 'utf-8', stdio: 'pipe' }
      );

      // Read transcript
      const txtPath = wavPath.replace('_temp.wav', '_temp.txt');
      let transcript = '';
      if (fs.existsSync(txtPath)) {
        transcript = fs.readFileSync(txtPath, 'utf-8').trim();
        fs.unlinkSync(txtPath);  // Cleanup
      }

      // Cleanup WAV
      if (fs.existsSync(wavPath)) {
        fs.unlinkSync(wavPath);
      }

      console.log(`  ✓ Transcribed: "${transcript.substring(0, 50)}${transcript.length > 50 ? '...' : ''}"`);
      return transcript;

    } catch (error) {
      console.error(`  ✗ Transcription failed: ${error.message}`);
      // Cleanup on error
      if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath);
      return '';
    }
  }

  /**
   * Build conversation from transcribed segments
   */
  buildConversation(segments) {
    // Group segments by turn
    const turnMap = new Map();
    for (const seg of segments) {
      if (!turnMap.has(seg.turn)) {
        turnMap.set(seg.turn, { turn: seg.turn });
      }
      if (seg.speaker === 'Umi') {
        turnMap.get(seg.turn).interviewer = {
          speaker: 'Umi',
          text: seg.transcript,
          durationMs: seg.durationMs,
          wordCount: this.countWords(seg.transcript)
        };
      } else {
        turnMap.get(seg.turn).interviewee = {
          speaker: 'Bot',
          text: seg.transcript,
          durationMs: seg.durationMs,
          wordCount: this.countWords(seg.transcript)
        };
      }
    }

    // Convert to array sorted by turn
    return Array.from(turnMap.values()).sort((a, b) => a.turn - b.turn);
  }

  /**
   * Calculate timing metrics
   */
  calculateMetrics(conversation) {
    const turns = [];
    const questionDurations = [];
    const answerDurations = [];

    for (const turn of conversation) {
      if (turn.interviewer?.durationMs) {
        questionDurations.push(turn.interviewer.durationMs);
      }
      if (turn.interviewee?.durationMs) {
        answerDurations.push(turn.interviewee.durationMs);
      }

      turns.push({
        turnNumber: turn.turn,
        questionDurationMs: turn.interviewer?.durationMs || null,
        answerDurationMs: turn.interviewee?.durationMs || null,
        umiTranscript: turn.interviewer?.text || '',
        botTranscript: turn.interviewee?.text || ''
      });
    }

    return {
      timing: {
        questionTime: this.computeStats(questionDurations),
        answerDuration: this.computeStats(answerDurations)
      },
      turns
    };
  }

  /**
   * Detect if interview completed naturally
   */
  detectCompletion(conversation) {
    const totalTurns = conversation.length;

    // Check for farewell phrases in last 2 turns
    const farewellPhrases = [
      'thank you', 'thanks for', 'that concludes', 'goodbye',
      'have a great day', "that's all", 'wrap up', 'appreciate'
    ];

    const lastTranscripts = conversation.slice(-2)
      .map(t => (t.interviewer?.text || '') + ' ' + (t.interviewee?.text || ''))
      .join(' ')
      .toLowerCase();

    const detectedFarewells = farewellPhrases.filter(p => lastTranscripts.includes(p));
    const naturalEnding = detectedFarewells.length > 0;

    let confidence = 0.5;
    if (totalTurns >= 8) confidence += 0.25;  // Expected ~8 questions
    if (naturalEnding) confidence += 0.25;

    return {
      status: confidence >= 0.7 ? 'COMPLETED' : 'INCOMPLETE',
      confidence: Math.round(confidence * 100) / 100,
      totalTurns,
      naturalEnding,
      farewellPhrasesDetected: detectedFarewells
    };
  }

  /**
   * Compute statistics for an array of values
   */
  computeStats(values) {
    if (values.length === 0) return null;

    const sorted = [...values].sort((a, b) => a - b);
    const sum = values.reduce((a, b) => a + b, 0);
    const mean = sum / values.length;

    const variance = values.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / values.length;
    const stdDev = Math.sqrt(variance);

    return {
      count: values.length,
      min: sorted[0],
      max: sorted[sorted.length - 1],
      mean: Math.round(mean),
      stdDev: Math.round(stdDev),
      p50: sorted[Math.floor(sorted.length * 0.5)],
      p90: sorted[Math.floor(sorted.length * 0.9)]
    };
  }

  /**
   * Count words in text
   */
  countWords(text) {
    if (!text) return 0;
    return text.split(/\s+/).filter(w => w.length > 0).length;
  }

  /**
   * Print formatted transcript to console
   */
  printTranscript(conversation) {
    console.log(`\n${'═'.repeat(70)}`);
    console.log('                    INTERVIEW TRANSCRIPT');
    console.log('═'.repeat(70));

    for (const turn of conversation) {
      console.log(`\n─── Turn ${turn.turn} ───\n`);

      if (turn.interviewer) {
        const duration = (turn.interviewer.durationMs / 1000).toFixed(1);
        console.log(`🎤 INTERVIEWER (Umi) (${duration}s):`);
        console.log(`   "${turn.interviewer.text}"\n`);
      }

      if (turn.interviewee) {
        const duration = (turn.interviewee.durationMs / 1000).toFixed(1);
        console.log(`🤖 INTERVIEWEE (Bot) (${duration}s):`);
        console.log(`   "${turn.interviewee.text}"`);
      }
    }

    console.log(`\n${'═'.repeat(70)}`);
    console.log('                      END OF TRANSCRIPT');
    console.log('═'.repeat(70));
  }
}

// CLI entry point
async function main() {
  const recordingsDir = process.argv[2] || './recordings';
  const reportsDir = process.argv[3] || './reports';

  const processor = new InterviewProcessor(recordingsDir);
  const report = await processor.process();

  if (report) {
    // Print transcript
    processor.printTranscript(report.conversation);

    // Save report
    fs.mkdirSync(reportsDir, { recursive: true });
    const reportPath = path.join(reportsDir, `transcript-${Date.now()}.json`);
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

    console.log(`\n✅ Report saved: ${reportPath}`);
    console.log(`\n${'─'.repeat(60)}`);
    console.log('SUMMARY');
    console.log('─'.repeat(60));
    console.log(`Total Turns:  ${report.completion.totalTurns}`);
    console.log(`Status:       ${report.completion.status} (${report.completion.confidence * 100}%)`);
    console.log(`Natural End:  ${report.completion.naturalEnding ? 'Yes' : 'No'}`);
    console.log('─'.repeat(60));

    // Optionally clean up recordings after processing
    if (process.env.CLEANUP_RECORDINGS === 'true') {
      console.log(`\n[cleanup] Removing processed recordings...`);
      const pcmFiles = fs.readdirSync(recordingsDir).filter(f => f.endsWith('.pcm'));
      for (const file of pcmFiles) {
        fs.unlinkSync(path.join(recordingsDir, file));
      }
      console.log(`[cleanup] Removed ${pcmFiles.length} PCM files`);
    }
  }
}

if (require.main === module) {
  main().catch(console.error);
}

module.exports = { InterviewProcessor };
