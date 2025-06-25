// vibe-player-v2.3/src/lib/services/analysis.service.ts
import { browser } from "$app/environment";
import type {
  SileroVadInitPayload,
  SileroVadProcessResultPayload,
  VadConfigPayload,
  WorkerMessage,
} from "$lib/types/worker.types";
import { VAD_WORKER_MSG_TYPE } from "$lib/types/worker.types";
import { VAD_CONSTANTS } from "$lib/utils";
import { analysisStore } from "$lib/stores/analysis.store";
import SileroVadWorker from "$lib/workers/sileroVad.worker?worker&inline"; // Ensure this path is correct

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: any) => void;
}

class AnalysisService {
  private static instance: AnalysisService;
  private worker: Worker | null = null;
  private isInitialized = false;
  private isInitializing = false;
  private nextMessageId = 0;
  private pendingRequests = new Map<string, PendingRequest>();

  private constructor() {}

  public static getInstance(): AnalysisService {
    if (!AnalysisService.instance) {
      AnalysisService.instance = new AnalysisService();
    }
    return AnalysisService.instance;
  }

  private generateMessageId(): string {
    return `vad_msg_${this.nextMessageId++}`;
  }

  private postMessageToWorker<T>(
    message: WorkerMessage<T>,
    transferList?: Transferable[],
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.worker && message.type !== VAD_WORKER_MSG_TYPE.INIT) {
        // Allow INIT even if worker is null initially
        return reject(new Error("VAD Worker not initialized."));
      }
      const messageId = this.generateMessageId();
      this.pendingRequests.set(messageId, { resolve, reject });

      // If worker is null and type is INIT, it means we are in the process of initializing.
      // The actual worker instance will be created shortly in the initialize method.
      // We queue the message and it will be processed once the worker is ready.
      if (this.worker) {
        this.worker.postMessage({ ...message, messageId }, transferList || []);
      } else if (message.type === VAD_WORKER_MSG_TYPE.INIT) {
        // Temporarily store the init message if worker isn't created yet.
        // This scenario is a bit tricky as postMessageToWorker is called from initialize()
        // before this.worker is assigned. For now, we assume this.worker will be set up by the caller (initialize)
        // immediately after this call for INIT messages.
        // A more robust solution might involve a queue for messages sent before worker is ready.
      } else {
        return reject(new Error("VAD Worker is not available."));
      }
    });
  }

  public async initialize(options?: {
    positiveThreshold?: number;
    negativeThreshold?: number;
  }): Promise<void> {
    if (!browser) return; // Ensure execution only in browser
    if (this.isInitialized || this.isInitializing) return;

    this.isInitializing = true;
    analysisStore.update((s) => ({
      ...s,
      vadStatus: "VAD service initializing...",
      vadInitialized: false,
      vadError: null,
    }));

    try {
      this.worker = new SileroVadWorker();
      this.worker.onmessage = this.handleWorkerMessage.bind(this);
      this.worker.onerror = this.handleWorkerError.bind(this);

      const modelResponse = await fetch(VAD_CONSTANTS.ONNX_MODEL_URL);
      if (!modelResponse.ok)
        throw new Error(
          `Failed to fetch ONNX model: ${modelResponse.statusText}`,
        );
      const modelBuffer = await modelResponse.arrayBuffer();

      const initPayload: SileroVadInitPayload = {
        origin: typeof window !== "undefined" ? window.location.origin : "", // Ensure origin is available
        modelBuffer,
        sampleRate: VAD_CONSTANTS.SAMPLE_RATE,
        frameSamples: VAD_CONSTANTS.DEFAULT_FRAME_SAMPLES,
        positiveThreshold:
          options?.positiveThreshold ||
          VAD_CONSTANTS.DEFAULT_POSITIVE_THRESHOLD,
        negativeThreshold:
          options?.negativeThreshold ||
          VAD_CONSTANTS.DEFAULT_NEGATIVE_THRESHOLD,
      };

      // Await the INIT message promise.
      // The resolve/reject for this promise is handled by handleWorkerMessage / handleWorkerError
      // when they process the INIT_SUCCESS or INIT_ERROR from the worker.
      await this.postMessageToWorker<SileroVadInitPayload>(
        { type: VAD_WORKER_MSG_TYPE.INIT, payload: initPayload },
        [initPayload.modelBuffer],
      );
    } catch (err) {
      this.handleWorkerError(err as Error); // Centralized error handling
      throw err; // Re-throw to ensure initialize() promise rejects
    }
  }

  public updateVadThresholds(
    positiveThreshold: number,
    negativeThreshold: number,
  ): void {
    if (!this.worker || !this.isInitialized) {
      console.warn("VAD service not ready for threshold update.");
      return;
    }
    const payload: VadConfigPayload = { positiveThreshold, negativeThreshold };
    this.postMessageToWorker({
      type: VAD_WORKER_MSG_TYPE.UPDATE_CONFIG,
      payload,
    }).catch((error) => console.error("Error updating VAD thresholds:", error));
  }

  public async processAudioForVad(audioBuffer: AudioBuffer): Promise<void> {
    if (!this.worker || !this.isInitialized) {
      analysisStore.update((s) => ({
        ...s,
        vadError: "VAD Service not initialized.",
        vadStatus: "Error",
      }));
      throw new Error("VAD Service not initialized.");
    }

    analysisStore.update((s) => ({
      ...s,
      vadStatus: "Resetting VAD state...",
      speechSegments: [],
      vadProbabilities: [],
    }));
    await this.postMessageToWorker({ type: VAD_WORKER_MSG_TYPE.RESET }); // Ensure reset is awaited or handled if it returns promise

    analysisStore.update((s) => ({ ...s, vadStatus: "Processing VAD..." }));

    const pcmData = audioBuffer.getChannelData(0);
    const frameSize = VAD_CONSTANTS.DEFAULT_FRAME_SAMPLES;

    for (let i = 0; i + frameSize <= pcmData.length; i += frameSize) {
      const audioFrame = pcmData.subarray(i, i + frameSize);
      const timestamp = i / audioBuffer.sampleRate;
      try {
        // Each PROCESS message should ideally be a promise we can await if order or completion matters
        // For live updates, sending and not awaiting might be fine, store updates on PROCESS_RESULT
        this.postMessageToWorker(
          {
            type: VAD_WORKER_MSG_TYPE.PROCESS,
            payload: { audioFrame, timestamp },
          },
          [audioFrame.buffer],
        );
      } catch (error) {
        console.error("Error posting PROCESS message to VAD worker:", error);
        analysisStore.update((s) => ({
          ...s,
          vadError: "Error processing audio frame.",
          vadStatus: "Error",
        }));
        // Optionally break or continue based on how critical this error is
        break;
      }
    }
    // The store update for "VAD processing complete" should ideally happen after the *last* PROCESS_RESULT is received.
    // This current placement means it updates after all PROCESS messages are *sent*, not processed.
    // For more accurate status, this might need adjustment based on worker communication flow.
    analysisStore.update((s) => ({
      ...s,
      vadStatus: "VAD processing loop complete. Waiting for final results.",
    }));
  }

  private handleWorkerMessage(event: MessageEvent<WorkerMessage<any>>): void {
    const { type, payload, error, messageId } = event.data;
    const request = messageId ? this.pendingRequests.get(messageId) : undefined;

    if (error && request) {
      request.reject(
        new Error(error instanceof Error ? error.message : String(error)),
      );
      if (type === `${VAD_WORKER_MSG_TYPE.INIT}_ERROR`) {
        // Check for specific init error type
        this.isInitializing = false;
        this.isInitialized = false;
        analysisStore.update((s) => ({
          ...s,
          vadStatus: "VAD initialization failed.",
          vadError: String(error),
          vadInitialized: false,
        }));
      }
    } else if (error) {
      console.error(`Received error from worker for type ${type}:`, error);
      if (type === `${VAD_WORKER_MSG_TYPE.INIT}_ERROR`) {
        this.isInitializing = false;
        this.isInitialized = false;
        analysisStore.update((s) => ({
          ...s,
          vadStatus: "VAD initialization failed.",
          vadError: String(error),
          vadInitialized: false,
        }));
      }
      // Handle other non-request related errors if necessary
    } else {
      switch (type) {
        case VAD_WORKER_MSG_TYPE.INIT_SUCCESS:
          this.isInitialized = true;
          this.isInitializing = false;
          analysisStore.update((s) => ({
            ...s,
            vadStatus: "VAD service initialized.",
            vadInitialized: true,
            vadError: null,
          }));
          request?.resolve(payload);
          break;
        case VAD_WORKER_MSG_TYPE.PROCESS_RESULT:
          const { speechSegments, probabilities } =
            payload as SileroVadProcessResultPayload;
          analysisStore.update((s) => ({
            ...s,
            speechSegments,
            vadProbabilities: probabilities,
            vadStatus: "VAD processing...",
          })); // Keep status as processing
          request?.resolve(payload);
          // Consider a different status update when all processing is truly done.
          break;
        // Handle other message types as needed
      }
    }
    if (messageId && request) this.pendingRequests.delete(messageId);
  }

  private handleWorkerError(err: Error | Event | string): void {
    const errorMsg =
      err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "Unknown VAD worker error";
    console.error("VAD Worker critical error:", errorMsg);
    this.isInitialized = false;
    this.isInitializing = false;
    this.worker?.terminate(); // Terminate worker on critical error
    this.worker = null;
    analysisStore.update((s) => ({
      ...s,
      vadStatus: "Critical VAD worker error.",
      vadError: errorMsg,
      vadInitialized: false,
      speechSegments: [],
      vadProbabilities: [],
    }));
    this.pendingRequests.forEach((req) =>
      req.reject(new Error(`VAD Worker failed critically: ${errorMsg}`)),
    );
    this.pendingRequests.clear();
  }

  public dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.isInitialized = false;
    this.isInitializing = false;
    this.pendingRequests.clear();
    // Reset relevant parts of the store to initial state
    analysisStore.update((s) => ({
      ...s,
      vadStatus: "VAD service disposed.",
      vadInitialized: false,
      speechSegments: [],
      vadProbabilities: [],
      vadError: null,
      lastVadResult: null, // if this property still exists from old versions
    }));
    AnalysisService.instance = null as any; // Allow re-creation
  }
}

export default AnalysisService.getInstance();
