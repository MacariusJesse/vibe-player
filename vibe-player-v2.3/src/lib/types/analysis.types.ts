// vibe-player-v2.3/src/lib/types/analysis.types.ts
import type { VadSpeechProbability } from "$lib/types/worker.types"; // <-- ADD THIS IMPORT

export interface AnalysisState {
  // VAD related properties
  vadStatus?: string;
  isSpeaking?: boolean;
  vadError?: string | null;
  vadInitialized?: boolean;
  vadPositiveThreshold: number; // Keep this
  vadNegativeThreshold: number; // Keep this

  // --- ADD/MODIFY THESE ---
  vadProbabilities: VadSpeechProbability[];
  speechSegments: { start: number; end: number }[];
  // --- END OF CHANGES ---

  // Spectrogram related properties
  spectrogramStatus?: string; // e.g., "Spectrogram worker initializing..."
  spectrogramError?: string | null;
  spectrogramData?: number[][] | null; // Assuming magnitudes from SpectrogramResultPayload are number[][]
  spectrogramInitialized?: boolean; // To track Spectrogram worker initialization

  // General analysis properties
  isLoading?: boolean; // For general loading states within the analysis domain
}
