#!/bin/bash

# Convert all PCM audio files to WAV format

echo "Converting audio files..."

# Convert captured audio files (48kHz)
for file in recordings/captured_audio_*.pcm; do
  if [ -f "$file" ]; then
    output="${file%.pcm}.wav"
    ffmpeg -f s16le -ar 48000 -ac 1 -i "$file" "$output" -y -loglevel quiet
    echo "✓ Converted: $output"
  fi
done

# Convert converted audio files (48kHz)
for file in recordings/converted_audio_*.pcm; do
  if [ -f "$file" ]; then
    output="${file%.pcm}.wav"
    ffmpeg -f s16le -ar 48000 -ac 1 -i "$file" "$output" -y -loglevel quiet
    echo "✓ Converted: $output"
  fi
done

# Convert response audio files (24kHz)
for file in recordings/response_audio_*.pcm; do
  if [ -f "$file" ]; then
    output="${file%.pcm}.wav"
    ffmpeg -f s16le -ar 24000 -ac 1 -i "$file" "$output" -y -loglevel quiet
    echo "✓ Converted: $output"
  fi
done

echo "Done! WAV files are in recordings/ directory"