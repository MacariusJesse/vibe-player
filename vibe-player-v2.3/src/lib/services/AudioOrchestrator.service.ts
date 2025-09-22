// vibe-player-v2.3/src/lib/services/AudioOrchestrator.service.ts
import { get } from "svelte/store";
import { playerStore } from "$lib/stores/player.store";
import { timeStore } from "$lib/stores/time.store";
import { statusStore } from "$lib/stores/status.store";
import { analysisStore } from "$lib/stores/analysis.store";
import audioEngine from "./audioEngine.service";
import dtmfService from "./dtmf.service";
import analysisService from "./analysis.service"; // <-- Add this import
import spectrogramService from "./spectrogram.service";
import { debounce } from "$lib/utils/async";
import { updateUrlWithParams } from "$lib/utils/urlState";
import {
  UI_CONSTANTS,
  URL_HASH_KEYS,
  VISUALIZER_CONSTANTS,
} from "$lib/utils/constants";
import type { PlayerState } from "$lib/types/player.types";
import type { AnalysisState } from "$lib/types/analysis.types"; // <-- Add this import
import { createWaveformData } from "$lib/utils/waveform";

// --- ADD THIS CONSTANT ---
const FILE_READ_TIMEOUT_MS = 15000; // 15 seconds

const initialPlayerStateSnapshot: PlayerState = {
  status: "idle",
  fileName: null,
  duration: 0,
  currentTime: 0,
  isPlaying: false,
  isPlayable: false,
  speed: 1.0,
  pitchShift: 0.0,
  gain: 1.0,
  sourceUrl: null,
  waveformData: undefined,
  error: null,
  audioBuffer: undefined,
  audioContextResumed: false,
  channels: undefined,
  sampleRate: undefined,
  lastProcessedChunk: undefined,
};

const prepareStateForLog = (state: any) => {
  const { waveformData, audioBuffer, ...rest } = state;
  return {
    ...rest,
    waveformData: waveformData
      ? `[${waveformData.length}ch, ${waveformData[0]?.length || 0}pts]`
      : undefined,
    audioBuffer: audioBuffer ? `[AudioBuffer Present]` : undefined,
  };
};

export class AudioOrchestrator {
  private static instance: AudioOrchestrator;
  private isBusy = false;

  private constructor() {}

  public static getInstance(): AudioOrchestrator {
    if (!AudioOrchestrator.instance) {
      AudioOrchestrator.instance = new AudioOrchestrator();
    }
    return AudioOrchestrator.instance;
  }

  // --- NEW PUBLIC METHODS ---
  public async loadFromFile(
    file: File,
    initialData?: {
      player?: Partial<PlayerState>;
      analysis?: Partial<AnalysisState>;
    },
  ) {
    await this._initiateLoadingProcess(file, initialData);
  }

  public async loadFromUrl(
    url: string,
    initialData?: {
      player?: Partial<PlayerState>;
      analysis?: Partial<AnalysisState>;
    },
  ) {
    await this._initiateLoadingProcess(url, initialData);
  }

  // --- REFACTORED PRIVATE METHOD ---
  private async _initiateLoadingProcess(
    source: File | string,
    initialData?: {
      player?: Partial<PlayerState>;
      analysis?: Partial<AnalysisState>;
    },
  ): Promise<void> {
    const sourceName = typeof source === "string" ? source : source.name;
    console.log(
      `[AO-LOG] _initiateLoadingProcess: Entered. Source: ${sourceName}`,
    );

    if (this.isBusy) {
      console.warn("[AO-LOG] Orchestrator is busy, skipping file load.");
      return;
    }
    this.isBusy = true;
    statusStore.set({
      message: `Loading ${sourceName}...`,
      type: "info",
      isLoading: true,
    });

    try {
      await audioEngine.stop();
      playerStore.set({
        ...initialPlayerStateSnapshot,
        fileName: sourceName,
        status: "loading",
        sourceUrl: typeof source === "string" ? source : null,
      });
      analysisStore.update((s) => ({
        ...s,
        dtmfResults: [],
        spectrogramData: null,
      }));
      timeStore.set(0);
      audioEngine.unlockAudio();

      statusStore.set({
        message: `Processing ${sourceName}...`,
        type: "info",
        isLoading: true,
      });

      let arrayBuffer: ArrayBuffer;
      if (typeof source === "string") {
        const response = await fetch(source);
        if (!response.ok)
          throw new Error(`Failed to fetch URL: ${response.statusText}`);
        arrayBuffer = await response.arrayBuffer();
      } else {
        // --- START OF CODE FIX ---
        console.log(
          "[AO-LOG] Attempting to get ArrayBuffer from File object with timeout...",
        );

        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `File reading timed out after ${FILE_READ_TIMEOUT_MS / 1000} seconds.`,
                ),
              ),
            FILE_READ_TIMEOUT_MS,
          ),
        );

        arrayBuffer = await Promise.race([
          source.arrayBuffer(),
          timeoutPromise,
        ]);

        console.log(
          "[AO-LOG] Successfully got ArrayBuffer. Size: " +
            arrayBuffer.byteLength,
        );
        // --- END OF CODE FIX ---
      }

      const audioBuffer = await audioEngine.decodeAudioData(arrayBuffer);
      const waveformData = createWaveformData(
        audioBuffer,
        VISUALIZER_CONSTANTS.SPEC_FIXED_WIDTH,
      );

      const analysisOptions = initialData?.analysis;

      const initResults = await Promise.allSettled([
        audioEngine.initializeWorker(audioBuffer),
        dtmfService.initialize(16000),
        // Pass the options to the analysis service initialize method
        analysisService.initialize({
          positiveThreshold: analysisOptions?.vadPositiveThreshold,
          negativeThreshold: analysisOptions?.vadNegativeThreshold,
        }),
        spectrogramService.initialize({ sampleRate: audioBuffer.sampleRate }),
      ]);

      if (initResults[0].status === "rejected") {
        throw new Error("Failed to initialize core audio engine.");
      }
      initResults.slice(1).forEach((result) => {
        if (result.status === "rejected")
          console.warn(
            `A non-critical analysis service failed to initialize.`,
            result.reason,
          );
      });

      playerStore.update((s) => ({
        ...s,
        duration: audioBuffer.duration,
        sampleRate: audioBuffer.sampleRate,
        channels: audioBuffer.numberOfChannels,
        isPlayable: true,
        audioBuffer: audioBuffer,
        error: null,
        status: "ready",
        waveformData: waveformData,
      }));

      // Also update the analysis store with the initial data
      if (initialData?.analysis) {
        analysisStore.update((s) => ({ ...s, ...initialData.analysis }));
      }

      if (initialData?.player && Object.keys(initialData.player).length > 0) {
        playerStore.update((s) => ({ ...s, ...initialData.player }));
        if (initialData.player.currentTime) {
          audioEngine.seek(initialData.player.currentTime);
        }
      }

      statusStore.set({
        isLoading: false,
        message: `Ready: ${sourceName}`,
        type: "success",
      });
      this.updateUrlFromState();

      const analysisPromises = [];
      if (initResults[1].status === "fulfilled")
        analysisPromises.push(dtmfService.process(audioBuffer));
      if (initResults[2].status === "fulfilled")
        analysisPromises.push(
          spectrogramService.process(audioBuffer.getChannelData(0)),
        );
      this._runBackgroundAnalysis(analysisPromises);
    } catch (e: any) {
      this.handleError(e);
    } finally {
      this.isBusy = false;
    }
  }

  // --- UNCHANGED PRIVATE/PUBLIC METHODS ---
  private _runBackgroundAnalysis(analysisPromises: Promise<any>[]) {
    Promise.allSettled(analysisPromises)
      .then((results) => {
        console.log("[AO-LOG] Background analysis tasks completed.", results);
        results.forEach((result) => {
          if (result.status === "rejected") {
            console.warn(
              "[AO-LOG] A background analysis task failed:",
              result.reason,
            );
            // Optionally, dispatch a non-critical error notification to the user
          }
        });
      })
      .catch((error) => {
        // This catch is for errors in the Promise.allSettled itself, which is unlikely
        console.error(
          "[AO-LOG] Unexpected error in background analysis coordination:",
          error,
        );
      });
  }
  public handleError(error: Error | string): void {
    const errorMessage = error instanceof Error ? error.message : error;
    console.error("[AO-LOG] Orchestrator Error:", error);
    statusStore.set({ message: errorMessage, type: "error", isLoading: false });
    playerStore.update((s) => ({
      ...s,
      error: errorMessage,
      status: "error",
      isPlayable: false,
    }));
  }
  private debouncedUrlUpdate = debounce(() => {
    this.updateUrlFromState();
  }, UI_CONSTANTS.DEBOUNCE_HASH_UPDATE_MS);
  public setupUrlSerialization(): void {
    // Subscribe to relevant stores and call debouncedUrlUpdate
    playerStore.subscribe(() => this.debouncedUrlUpdate());
    timeStore.subscribe(() => {
      // Only update URL due to time changes if a file is loaded and playable
      const pStore = get(playerStore);
      if (pStore.isPlayable && pStore.status !== "loading") {
        this.debouncedUrlUpdate();
      }
    });
  }

  public updateUrlFromState = (): void => {
    if (typeof window === "undefined") return;
    const pStore = get(playerStore);
    const tStore = get(timeStore);
    const params: Record<string, string> = {};

    if (!pStore.isPlayable && pStore.status !== "loading") {
      updateUrlWithParams({});
      return;
    }

    if (pStore.speed !== 1.0)
      params[URL_HASH_KEYS.SPEED] = pStore.speed.toFixed(2);
    if (pStore.pitchShift !== 0.0)
      params[URL_HASH_KEYS.PITCH] = pStore.pitchShift.toFixed(2);
    if (pStore.gain !== 1.0)
      params[URL_HASH_KEYS.GAIN] = pStore.gain.toFixed(2);

    // ADD THIS for URL serialization
    if (pStore.sourceUrl) {
      params[URL_HASH_KEYS.AUDIO_URL] = pStore.sourceUrl;
    }

    if (tStore > 0.1 && (!pStore.duration || tStore < pStore.duration - 0.1)) {
      params[URL_HASH_KEYS.TIME] = tStore.toFixed(
        UI_CONSTANTS.URL_TIME_PRECISION,
      );
    }

    updateUrlWithParams(params);
  };

  // --- Passthrough methods to audioEngine ---
  public play(): void {
    console.log("[AO-LOG] play called");
    if (!get(playerStore).isPlayable) {
      console.warn("[AO-LOG] Play called but not playable.");
      return;
    }
    audioEngine.play();
  }

  public pause(): void {
    console.log("[AO-LOG] pause called");
    audioEngine.pause();
  }

  public stop(): void {
    // This might be redundant if stop just means pause and reset time
    console.log("[AO-LOG] stop called");
    audioEngine.stop(); // audioEngine.stop() should handle resetting time if that's the desired behavior
    timeStore.set(0); // Explicitly reset time in the store as well
    playerStore.update((s) => ({ ...s, isPlaying: false, currentTime: 0 }));
  }

  public seek(time: number): void {
    console.log(`[AO-LOG] seek called with time: ${time}`);
    if (!get(playerStore).isPlayable) return;
    audioEngine.seek(time);
  }

  public setSpeed(speed: number): void {
    console.log(`[AO-LOG] setSpeed called with speed: ${speed}`);
    if (!get(playerStore).isPlayable) return;
    audioEngine.setSpeed(speed);
  }

  public setPitchShift(pitch: number): void {
    console.log(`[AO-LOG] setPitchShift called with pitch: ${pitch}`);
    if (!get(playerStore).isPlayable) return;
    audioEngine.setPitchShift(pitch);
  }

  public setGain(gain: number): void {
    console.log(`[AO-LOG] setGain called with gain: ${gain}`);
    if (!get(playerStore).isPlayable) return;
    audioEngine.setGain(gain);
  }

  public toggleLoop(loop: boolean): void {
    console.log(`[AO-LOG] toggleLoop called with loop: ${loop}`);
    if (!get(playerStore).isPlayable) return;
    audioEngine.toggleLoop(loop);
  }
}

export default AudioOrchestrator.getInstance();
