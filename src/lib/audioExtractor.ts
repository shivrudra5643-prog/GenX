import { extractAudioFromVideoChunked } from "../services/gemini";

export interface VideoMetadata {
  durationSeconds: number;
  width: number;
  height: number;
}

export interface ExtractedAudioResult {
  fileName: string;
  originalSizeBytes: number;
  audioId?: string;
  audioBase64?: string;
  audioBlob?: Blob;
  audioObjectUrl: string;
  mimeType: string;
  fileExtension: "wav" | "mp3";
  audioSizeBytes: number;
  durationSeconds: number;
  sampleRate: number;
  width: number;
  height: number;
  peaks: number[];
  method: "browser" | "server";
}

const VIDEO_EXTENSIONS = [
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
  ".m4v",
  ".ogv",
  ".mpeg",
  ".mpg",
  ".3gp",
  ".wmv",
  ".flv",
];

const MAX_VIDEO_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
const MAX_BROWSER_DECODE_BYTES = 100 * 1024 * 1024;
const MAX_INLINE_WAV_BYTES = 14 * 1024 * 1024; // Avoid hitting ~32 MB proxy limit on base64 JSON POST

export function isVideoFile(file: File): boolean {
  if (file.type && file.type.startsWith("video/")) {
    return true;
  }
  const lower = file.name.toLowerCase();
  return VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatDuration(totalSeconds: number): string {
  if (!totalSeconds || !isFinite(totalSeconds) || totalSeconds < 0) return "0:00";
  const rounded = Math.round(totalSeconds);
  const hrs = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function readVideoMetadata(file: File): Promise<VideoMetadata> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const objectUrl = URL.createObjectURL(file);
    let settled = false;

    const done = (meta: VideoMetadata) => {
      if (settled) return;
      settled = true;
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(objectUrl);
      resolve(meta);
    };

    const timer = window.setTimeout(() => done({ durationSeconds: 0, width: 0, height: 0 }), 5000);

    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;

    video.onloadedmetadata = () => {
      window.clearTimeout(timer);
      done({
        durationSeconds: isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
      });
    };

    video.onerror = () => {
      window.clearTimeout(timer);
      done({ durationSeconds: 0, width: 0, height: 0 });
    };

    video.src = objectUrl;
  });
}

function chooseSampleRate(durationSeconds: number): number {
  if (durationSeconds > 14 * 60) return 8000;
  if (durationSeconds > 7 * 60) return 12000;
  return 16000;
}

function computePeaks(samples: Float32Array, barCount = 64): number[] {
  if (!samples.length) return Array(barCount).fill(0.2);
  const blockSize = Math.max(1, Math.floor(samples.length / barCount));
  const peaks: number[] = [];
  let maxPeak = 0.001;

  for (let i = 0; i < barCount; i++) {
    const start = i * blockSize;
    const end = Math.min(samples.length, start + blockSize);
    let sumSq = 0;
    let count = 0;
    const step = Math.max(1, Math.floor((end - start) / 256));
    for (let j = start; j < end; j += step) {
      const s = samples[j];
      sumSq += s * s;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    peaks.push(rms);
    if (rms > maxPeak) maxPeak = rms;
  }

  return peaks.map((p) => Math.max(0.08, Math.min(1, p / maxPeak)));
}

function createBalancedFallbackPeaks(barCount = 64): number[] {
  return Array.from({ length: barCount }, (_, i) => {
    const t = i / barCount;
    const env = 0.35 + 0.45 * Math.sin(t * Math.PI);
    const mod = 0.65 + 0.35 * Math.abs(Math.sin(i * 1.7));
    return Math.max(0.12, Math.min(0.95, env * mod));
  });
}

function encodeMonoWav(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

function arrayBufferToBase64(buffer: ArrayBuffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([buffer], { type: "audio/wav" });
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = reader.result as string;
      const comma = res.indexOf(",");
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(new Error("Failed to encode extracted audio."));
    reader.readAsDataURL(blob);
  });
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function computePeaksFromEncodedAudio(audioBytes: ArrayBuffer): Promise<number[]> {
  const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
  if (!AudioCtx) return createBalancedFallbackPeaks(64);
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(audioBytes.slice(0));
    const channel = decoded.getChannelData(0);
    return computePeaks(channel, 64);
  } catch {
    return createBalancedFallbackPeaks(64);
  } finally {
    ctx.close().catch(() => {});
  }
}

async function extractInBrowser(
  file: File,
  onProgress?: (stage: string) => void
): Promise<{
  audioBlob: Blob;
  audioBase64: string;
  durationSeconds: number;
  sampleRate: number;
  peaks: number[];
}> {
  const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error("Web Audio API unavailable");
  }

  onProgress?.("Decoding video audio track...");
  const arrayBuffer = await file.arrayBuffer();
  const audioCtx = new AudioCtx();

  try {
    const decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
    if (!decodedBuffer.numberOfChannels || decodedBuffer.duration <= 0) {
      throw new Error("NO_AUDIO_TRACK");
    }

    const sampleRate = chooseSampleRate(decodedBuffer.duration);
    const estimatedWavBytes = Math.ceil(decodedBuffer.duration * sampleRate * 2) + 44;
    if (estimatedWavBytes > MAX_INLINE_WAV_BYTES) {
      throw new Error("WAV_TOO_LARGE_FOR_INLINE");
    }

    const targetLength = Math.max(1, Math.ceil(decodedBuffer.duration * sampleRate));
    onProgress?.(`Optimizing audio (${Math.round(sampleRate / 1000)} kHz mono)...`);
    const offlineCtx = new OfflineAudioContext(1, targetLength, sampleRate);
    const source = offlineCtx.createBufferSource();
    source.buffer = decodedBuffer;
    source.connect(offlineCtx.destination);
    source.start(0);

    const rendered = await offlineCtx.startRendering();
    const monoSamples = rendered.getChannelData(0);
    const peaks = computePeaks(monoSamples, 64);
    const wavBlob = encodeMonoWav(monoSamples, sampleRate);
    const wavBuffer = await wavBlob.arrayBuffer();
    const audioBase64 = await arrayBufferToBase64(wavBuffer);

    return {
      audioBlob: wavBlob,
      audioBase64,
      durationSeconds: rendered.duration,
      sampleRate,
      peaks,
    };
  } finally {
    audioCtx.close().catch(() => {});
  }
}

export async function extractAudioFromVideo(
  file: File,
  onProgress?: (stage: string) => void
): Promise<ExtractedAudioResult> {
  if (file.size > MAX_VIDEO_BYTES) {
    throw new Error("Video file is too large (max 10 GB). Please trim or compress the video first.");
  }

  onProgress?.("Reading video details...");
  const meta = await readVideoMetadata(file);

  // Use instant browser extraction when file is moderate size and resulting WAV stays well under proxy limits
  const estimatedTooLongForWav = meta.durationSeconds > 6.5 * 60;
  let browserError: unknown = null;

  if (file.size <= MAX_BROWSER_DECODE_BYTES && !estimatedTooLongForWav) {
    try {
      const local = await extractInBrowser(file, onProgress);
      const audioObjectUrl = URL.createObjectURL(local.audioBlob);
      return {
        fileName: file.name,
        originalSizeBytes: file.size,
        audioBase64: local.audioBase64,
        audioBlob: local.audioBlob,
        audioObjectUrl,
        mimeType: "audio/wav",
        fileExtension: "wav",
        audioSizeBytes: local.audioBlob.size,
        durationSeconds: local.durationSeconds || meta.durationSeconds,
        sampleRate: local.sampleRate,
        width: meta.width,
        height: meta.height,
        peaks: local.peaks,
        method: "browser",
      };
    } catch (err) {
      browserError = err;
      console.info("Falling back to chunked server audio extraction:", err);
    }
  }

  // Chunked upload (4 MB chunks) avoids Cloud Run's ~32 MB request body limit and encodes compact MP3
  try {
    const serverRes = await extractAudioFromVideoChunked(file, onProgress);
    const mimeType = serverRes.mimeType || "audio/mp3";
    const fileExtension: "mp3" | "wav" = serverRes.fileExtension || (mimeType.includes("wav") ? "wav" : "mp3");

    let audioBlob: Blob | undefined;
    let audioObjectUrl = serverRes.audioStreamUrl || "";
    let peaks: number[] = createBalancedFallbackPeaks(64);

    if (serverRes.audioBase64) {
      const rawBytes = base64ToUint8Array(serverRes.audioBase64);
      const buf = rawBytes.buffer.slice(
        rawBytes.byteOffset,
        rawBytes.byteOffset + rawBytes.byteLength
      ) as ArrayBuffer;
      audioBlob = new Blob([buf], { type: mimeType });
      audioObjectUrl = URL.createObjectURL(audioBlob);
      if (buf.byteLength <= 15 * 1024 * 1024) {
        peaks = await computePeaksFromEncodedAudio(buf);
      }
    }

    return {
      fileName: file.name,
      originalSizeBytes: file.size,
      audioId: serverRes.audioId,
      audioBase64: serverRes.audioBase64,
      audioBlob,
      audioObjectUrl,
      mimeType,
      fileExtension,
      audioSizeBytes: serverRes.sizeBytes || audioBlob?.size || 0,
      durationSeconds: serverRes.durationSeconds || meta.durationSeconds,
      sampleRate: serverRes.sampleRate || 16000,
      width: meta.width,
      height: meta.height,
      peaks,
      method: "server",
    };
  } catch (serverErr: any) {
    const message =
      serverErr?.message ||
      (browserError as any)?.message ||
      "Failed to extract audio from this video.";
    throw new Error(message);
  }
}
