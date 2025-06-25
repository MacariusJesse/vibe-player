// vibe-player-v2.3/src/lib/workers/sileroVad.worker.ts
import * as ort from "onnxruntime-web";
import type {
  VadConfigPayload,
  VadSpeechProbability,
  WorkerMessage,
  SileroVadInitPayload,
  SileroVadProcessPayload,
  SileroVadProcessResultPayload,
} from "../types/worker.types";
import { VAD_WORKER_MSG_TYPE } from "../types/worker.types";
import { assert } from "../utils/assert";

// --- Worker State ---
let vadSession: ort.InferenceSession | null = null;
let sampleRate: number = 16000;
let frameSamples: number = 1536;
let positiveThreshold: number = 0.5;
let negativeThreshold: number = 0.35;
let _h: ort.Tensor | null = null;
let _c: ort.Tensor | null = null;
let srTensor: ort.Tensor | null = null;
let allProbabilities: VadSpeechProbability[] = [];

// --- Helper Functions ---
function calculateSegments(
  probabilities: VadSpeechProbability[],
  positive: number,
  negative: number,
): { start: number; end: number }[] {
  const segments: { start: number; end: number }[] = [];
  let currentSegment: { start: number; end: number } | null = null;

  probabilities.forEach((prob) => {
    if (prob.score >= positive && !currentSegment) {
      currentSegment = { start: prob.time, end: prob.time };
    }
    if (prob.score < negative && currentSegment) {
      currentSegment.end = prob.time;
      segments.push(currentSegment);
      currentSegment = null;
    }
  });

  if (currentSegment) {
    // If the last probability was positive, end the segment at the last probability time
    if (probabilities.length > 0) {
      currentSegment.end = probabilities[probabilities.length - 1].time;
      segments.push(currentSegment);
    }
  }
  return segments;
}

// --- Message Handler ---
self.onmessage = async (event: MessageEvent<WorkerMessage>) => {
  const { type, payload, messageId } = event.data;

  try {
    switch (type) {
      case VAD_WORKER_MSG_TYPE.INIT: {
        const initPayload = payload as SileroVadInitPayload;
        assert(initPayload.origin, "INIT payload is missing `origin`.");
        ort.env.wasm.wasmPaths = `${initPayload.origin}/`;
        vadSession = await ort.InferenceSession.create(
          initPayload.modelBuffer,
          {
            executionProviders: ["wasm"],
          },
        );
        sampleRate = initPayload.sampleRate;
        frameSamples = initPayload.frameSamples;
        positiveThreshold = initPayload.positiveThreshold || 0.5;
        negativeThreshold = initPayload.negativeThreshold || 0.35;
        _h = new ort.Tensor(
          "float32",
          new Float32Array(128).fill(0),
          [2, 1, 64],
        );
        _c = new ort.Tensor(
          "float32",
          new Float32Array(128).fill(0),
          [2, 1, 64],
        );
        srTensor = new ort.Tensor("int32", new Int32Array([sampleRate]), [1]);
        allProbabilities = [];
        self.postMessage({ type: VAD_WORKER_MSG_TYPE.INIT_SUCCESS, messageId });
        break;
      }

      case VAD_WORKER_MSG_TYPE.PROCESS: {
        if (!vadSession || !_h || !_c || !srTensor)
          throw new Error("VAD not initialized.");
        const { audioFrame, timestamp } = payload as SileroVadProcessPayload;
        assert(audioFrame, "PROCESS payload missing `audioFrame`.");

        const inputTensor = new ort.Tensor("float32", audioFrame, [
          1,
          audioFrame.length,
        ]);
        const feeds = { input: inputTensor, sr: srTensor, h: _h, c: _c };
        const results = await vadSession.run(feeds);

        _h = results.hn;
        _c = results.cn;
        const score = (results.output.data as Float32Array)[0];

        allProbabilities.push({ time: timestamp!, score });

        const speechSegments = calculateSegments(
          allProbabilities,
          positiveThreshold,
          negativeThreshold,
        );
        const resultPayload: SileroVadProcessResultPayload = {
          speechSegments,
          probabilities: allProbabilities,
        };
        self.postMessage({
          type: VAD_WORKER_MSG_TYPE.PROCESS_RESULT,
          payload: resultPayload,
          messageId,
        });
        break;
      }

      case VAD_WORKER_MSG_TYPE.UPDATE_CONFIG: {
        const { positiveThreshold: newPos, negativeThreshold: newNeg } =
          payload as VadConfigPayload;
        positiveThreshold = newPos;
        negativeThreshold = newNeg;
        const speechSegments = calculateSegments(
          allProbabilities,
          positiveThreshold,
          negativeThreshold,
        );
        const resultPayload: SileroVadProcessResultPayload = {
          speechSegments,
          probabilities: allProbabilities, // Send back the original probabilities
        };
        self.postMessage({
          type: VAD_WORKER_MSG_TYPE.PROCESS_RESULT,
          payload: resultPayload,
          messageId,
        });
        break;
      }

      case VAD_WORKER_MSG_TYPE.RESET: {
        _h = new ort.Tensor(
          "float32",
          new Float32Array(128).fill(0),
          [2, 1, 64],
        );
        _c = new ort.Tensor(
          "float32",
          new Float32Array(128).fill(0),
          [2, 1, 64],
        );
        allProbabilities = [];
        // No need to post a message back, or if so, define a RESET_SUCCESS type
        break;
      }
    }
  } catch (error) {
    const e = error as Error;
    // Ensure type is a string before appending _ERROR
    const errorType =
      typeof type === "string" ? `${type}_ERROR` : "UNKNOWN_WORKER_ERROR";
    self.postMessage({ type: errorType, error: e.message, messageId });
  }
};
