// vibe-player-v2.3/src/lib/stores/analysis.store.ts
import { writable } from "svelte/store";
import type { AnalysisState } from "$lib/types/analysis.types";
import { VAD_CONSTANTS } from "$lib/utils"; // <-- ADD THIS IMPORT

const initialState: AnalysisState = {
  vadStatus: undefined,
  isSpeaking: undefined,
  vadError: null,
  vadInitialized: false,
  vadPositiveThreshold: VAD_CONSTANTS.DEFAULT_POSITIVE_THRESHOLD, // Use constant
  vadNegativeThreshold: VAD_CONSTANTS.DEFAULT_NEGATIVE_THRESHOLD, // Use constant
  vadProbabilities: [], // <-- ADD THIS
  speechSegments: [], // <-- ADD THIS

  spectrogramStatus: undefined,
  spectrogramError: null,
  spectrogramData: null,
  spectrogramInitialized: false,

  isLoading: false,
};

export const analysisStore = writable<AnalysisState>(initialState);
