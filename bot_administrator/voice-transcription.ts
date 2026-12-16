import { AssemblyAI } from "assemblyai";

export function createVoiceTranscriber(apiKey: string) {
  const client = new AssemblyAI({ apiKey });

  return async (audio: Buffer): Promise<string> => {
    const transcript = await client.transcripts.transcribe({
      audio,
      speech_models: ["universal-2"],
      language_detection: true,
    }, { pollingTimeout: 120_000 });

    const text = transcript.text?.trim();
    if (transcript.status !== "completed" || !text) {
      throw new Error("Voice transcription produced no text");
    }
    return text;
  };
}
