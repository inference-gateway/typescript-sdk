import { readFile } from 'node:fs/promises';
import { InferenceGatewayClient } from '@inference-gateway/sdk';

const main = async () => {
  const path = process.argv[2];
  if (!path) {
    console.error('Usage: npm start -- <audio.wav>');
    process.exit(1);
  }

  const client = new InferenceGatewayClient({
    baseURL: 'http://localhost:8080/v1',
  });

  const transcription = await client.createTranscription({
    file: new Blob([await readFile(path)], { type: 'audio/wav' }),
    model: 'local/whisper-tiny',
  });

  console.log(
    typeof transcription === 'string' ? transcription : transcription.text
  );
};

main();
