# Transcriptions Example

This example transcribes a wav file with `createTranscription`, using the
gateway's built-in `local/whisper-tiny` engine - no provider key is needed.

## Getting Started

1. Ensure you have the Inference Gateway running locally or have access to an
   instance. If not, please read the [Quick Start](../README.md#quick-start)
   section in the main README.

2. Install the dependencies:

   ```bash
   npm install
   ```

3. Run the example with the path to a wav file:

   ```bash
   npm start -- speech.wav
   ```

## Notes

- The first call can answer `503` with a `Retry-After` header while the
  gateway downloads the whisper binary and model - run it again after that.
- Pass `response_format: 'text'`, `srt` or `vtt` to get plain text instead of
  the transcription object, and `verbose_json` with `timestamp_granularities`
  for word or segment timestamps.
