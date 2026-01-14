#!/bin/bash
# Convert PCM recordings to MP3 and optionally merge them
#
# Usage:
#   ./convert-recordings.sh [options] [recordings_dir]
#
# Options:
#   --merge    Merge all files into a single conversation MP3
#   --help     Show this help message
#
# Examples:
#   ./convert-recordings.sh                    # Convert all PCM files to MP3
#   ./convert-recordings.sh --merge            # Convert and merge into one file
#   ./convert-recordings.sh ./my-recordings    # Use custom directory
#   ./convert-recordings.sh --merge ./my-dir   # Merge files from custom directory
#
# Expected file format: XXX_umi.pcm, XXX_agent.pcm (e.g., 001_umi.pcm, 001_agent.pcm)
# Output: recordings/mp3/XXX_umi.mp3, XXX_agent.mp3, conversation_merged.mp3

set -e

# Show help
if [[ "$1" == "--help" || "$1" == "-h" ]]; then
    head -20 "$0" | tail -17
    exit 0
fi

# Configuration
RECORDINGS_DIR="${2:-./recordings}"
SILENCE_DURATION=1  # 1 second silence between turns

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Parse arguments
MERGE=false
if [[ "$1" == "--merge" ]]; then
    MERGE=true
    RECORDINGS_DIR="${2:-./recordings}"
elif [[ -n "$1" && "$1" != "--merge" ]]; then
    RECORDINGS_DIR="$1"
fi

echo -e "${GREEN}=== PCM to MP3 Converter ===${NC}"
echo "Recordings directory: $RECORDINGS_DIR"
echo "Merge mode: $MERGE"
echo ""

# Check if ffmpeg is installed
if ! command -v ffmpeg &> /dev/null; then
    echo -e "${RED}Error: ffmpeg is not installed${NC}"
    echo "Install with: brew install ffmpeg (macOS) or apt install ffmpeg (Linux)"
    exit 1
fi

# Check if recordings directory exists
if [[ ! -d "$RECORDINGS_DIR" ]]; then
    echo -e "${RED}Error: Recordings directory not found: $RECORDINGS_DIR${NC}"
    exit 1
fi

# Create output directory
OUTPUT_DIR="$RECORDINGS_DIR/mp3"
mkdir -p "$OUTPUT_DIR"

# Find all PCM files matching the pattern (XXX_umi.pcm or XXX_agent.pcm)
PCM_FILES=$(find "$RECORDINGS_DIR" -maxdepth 1 -name "*_umi.pcm" -o -name "*_agent.pcm" 2>/dev/null | sort)

if [[ -z "$PCM_FILES" ]]; then
    echo -e "${YELLOW}No PCM files found matching pattern *_umi.pcm or *_agent.pcm${NC}"
    echo "Looking for files in: $RECORDINGS_DIR"
    exit 0
fi

echo -e "${GREEN}Found PCM files:${NC}"
echo "$PCM_FILES" | while read f; do echo "  - $(basename "$f")"; done
echo ""

# Convert each PCM file to MP3
echo -e "${GREEN}Converting to MP3...${NC}"
CONVERTED_FILES=()

for pcm_file in $PCM_FILES; do
    filename=$(basename "$pcm_file" .pcm)
    mp3_file="$OUTPUT_DIR/${filename}.mp3"

    # Determine sample rate based on file type
    if [[ "$filename" == *"_umi"* ]]; then
        # Umi audio is captured at 48kHz
        SAMPLE_RATE=48000
    else
        # Agent audio is 24kHz from Gemini
        SAMPLE_RATE=24000
    fi

    echo "  Converting: $filename.pcm (${SAMPLE_RATE}Hz) -> $filename.mp3"

    # Convert PCM (16-bit signed, mono) to MP3
    ffmpeg -y -f s16le -ar "$SAMPLE_RATE" -ac 1 -i "$pcm_file" \
        -codec:a libmp3lame -qscale:a 2 \
        "$mp3_file" 2>/dev/null

    CONVERTED_FILES+=("$mp3_file")
done

echo -e "${GREEN}✓ Converted ${#CONVERTED_FILES[@]} files to MP3${NC}"
echo ""

# Merge files if requested
if [[ "$MERGE" == true ]]; then
    echo -e "${GREEN}Merging files into single conversation...${NC}"

    # Create a temporary file list for ffmpeg concat
    CONCAT_LIST="$OUTPUT_DIR/concat_list.txt"
    SILENCE_FILE="$OUTPUT_DIR/silence.mp3"

    # Generate 1 second of silence at 24kHz (common sample rate for output)
    ffmpeg -y -f lavfi -i anullsrc=r=24000:cl=mono -t "$SILENCE_DURATION" \
        -codec:a libmp3lame -qscale:a 2 \
        "$SILENCE_FILE" 2>/dev/null

    # Build concat list with silence between turns
    > "$CONCAT_LIST"

    # Get unique turn numbers and process in order
    TURN_NUMS=$(echo "$PCM_FILES" | xargs -n1 basename | sed 's/_.*$//' | sort -u)

    FIRST=true
    for turn in $TURN_NUMS; do
        UMI_FILE="$OUTPUT_DIR/${turn}_umi.mp3"
        AGENT_FILE="$OUTPUT_DIR/${turn}_agent.mp3"

        # Add silence before each turn (except first)
        if [[ "$FIRST" != true ]]; then
            echo "file 'silence.mp3'" >> "$CONCAT_LIST"
        fi
        FIRST=false

        # Add Umi's question if it exists
        if [[ -f "$UMI_FILE" ]]; then
            echo "file '${turn}_umi.mp3'" >> "$CONCAT_LIST"
            echo "  Turn $turn: Added Umi audio"
        fi

        # Add brief pause between umi and agent
        echo "file 'silence.mp3'" >> "$CONCAT_LIST"

        # Add Agent's response if it exists
        if [[ -f "$AGENT_FILE" ]]; then
            echo "file '${turn}_agent.mp3'" >> "$CONCAT_LIST"
            echo "  Turn $turn: Added Agent audio"
        fi
    done

    # Merge all files
    MERGED_FILE="$OUTPUT_DIR/conversation_merged.mp3"
    ffmpeg -y -f concat -safe 0 -i "$CONCAT_LIST" \
        -codec:a libmp3lame -qscale:a 2 \
        "$MERGED_FILE" 2>/dev/null

    # Clean up temp files
    rm -f "$CONCAT_LIST" "$SILENCE_FILE"

    echo -e "${GREEN}✓ Created merged file: $MERGED_FILE${NC}"
fi

echo ""
echo -e "${GREEN}=== Conversion Complete ===${NC}"
echo "Output directory: $OUTPUT_DIR"
ls -la "$OUTPUT_DIR"