import express from "express";
import path from "path";
import fs from "fs";
import os from "os";
import crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";

const execFileAsync = promisify(execFile);

const ALLOWED_VIDEO_EXTENSIONS = new Set([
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
]);

function getSafeVideoExtension(filename?: string, contentType?: string): string {
  if (filename) {
    const ext = path.extname(filename).toLowerCase();
    if (ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
      return ext;
    }
  }
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("webm")) return ".webm";
  if (ct.includes("quicktime") || ct.includes("mov")) return ".mov";
  if (ct.includes("matroska") || ct.includes("mkv")) return ".mkv";
  if (ct.includes("avi") || ct.includes("msvideo")) return ".avi";
  if (ct.includes("ogg")) return ".ogv";
  return ".mp4";
}

async function probeMediaInfo(filePath: string): Promise<{ durationSeconds: number; hasAudio: boolean }> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v", "error",
        "-show_entries", "format=duration:stream=codec_type",
        "-of", "json",
        filePath,
      ],
      { timeout: 30000 }
    );
    const parsed = JSON.parse(stdout || "{}");
    const durationRaw = parseFloat(parsed?.format?.duration);
    const durationSeconds = !isNaN(durationRaw) && durationRaw > 0 ? durationRaw : 0;
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const hasAudio = streams.some((s: any) => s?.codec_type === "audio");
    return { durationSeconds, hasAudio };
  } catch (err) {
    console.warn("ffprobe warning:", err);
    return { durationSeconds: 0, hasAudio: true };
  }
}

function getGeminiClient(customApiKey?: string): { ai: GoogleGenAI; apiKey: string } {
  const apiKey = (customApiKey && customApiKey.trim()) || process.env.API_KEY || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured in the server environment. Please set it in Settings > Secrets.");
  }
  return { ai: new GoogleGenAI({ apiKey }), apiKey };
}

function formatGeminiError(err: any): { message: string; code?: number } {
  console.error("Gemini API Error:", err);
  let rawMsg = err?.message || String(err);
  let code = err?.status || err?.code;

  try {
    const parsed = JSON.parse(rawMsg);
    if (parsed?.error?.message) {
      rawMsg = parsed.error.message;
      code = parsed.error.code || code;
    }
  } catch {
    // not JSON
  }

  if (
    code === 403 ||
    rawMsg.includes("403") ||
    rawMsg.includes("PERMISSION_DENIED") ||
    rawMsg.includes("The caller does not have permission")
  ) {
    return {
      message:
        "Permission denied (403): The Gemini API key lacks permission or is invalid. Please verify your GEMINI_API_KEY in the Settings > Secrets menu.",
      code: 403,
    };
  }
  if (code === 429 || rawMsg.includes("429") || rawMsg.includes("RESOURCE_EXHAUSTED")) {
    const isZeroFreeTier = rawMsg.includes("limit: 0") || rawMsg.includes("free_tier");
    if (isZeroFreeTier) {
      return {
        message:
          "Paid API key required (429): Image and video generation models require a billing-enabled Gemini API key (free tier limit is 0). Please select a paid key in Settings > Secrets.",
        code: 429,
      };
    }
    return {
      message:
        "Quota exceeded (429): Gemini API rate limit reached. Please wait a moment or check your billing quota in Settings > Secrets.",
      code: 429,
    };
  }
  if (code === 400 || rawMsg.includes("API_KEY_INVALID")) {
    return {
      message: "Invalid API key (400): Please check your GEMINI_API_KEY in Settings > Secrets.",
      code: 400,
    };
  }
  if (code === 503 || rawMsg.includes("503") || rawMsg.includes("UNAVAILABLE")) {
    return {
      message: "Gemini AI model is temporarily experiencing high demand. Please try again in a few moments.",
      code: 503,
    };
  }
  return { message: rawMsg || "Failed to process request with Gemini AI", code: typeof code === "number" ? code : 500 };
}

async function withRetry<T>(fn: () => Promise<T>, retries = 2, delayMs = 1500): Promise<T> {
  let lastError: any;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      const msg = err?.message || String(err);
      const isTransient =
        msg.includes("503") ||
        msg.includes("UNAVAILABLE") ||
        msg.includes("high demand") ||
        msg.includes("fetch failed");
      if (isTransient && i < retries) {
        await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function normalizeAspectRatio(ratio?: string): "1:1" | "3:4" | "4:3" | "9:16" | "16:9" {
  if (!ratio) return "16:9";
  if (["1:1", "3:4", "4:3", "9:16", "16:9"].includes(ratio)) {
    return ratio as "1:1" | "3:4" | "4:3" | "9:16" | "16:9";
  }
  // Map custom ratios like 9/16, vertical, etc.
  if (ratio.includes("9") && ratio.includes("16")) {
    return ratio.startsWith("9") ? "9:16" : "16:9";
  }
  if (ratio.includes("4") && ratio.includes("3")) {
    return ratio.startsWith("4") ? "4:3" : "3:4";
  }
  return "16:9";
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: "80mb" }));
  app.use(express.urlencoded({ extended: true, limit: "80mb" }));

  // Health check
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      hasKey: Boolean(process.env.API_KEY || process.env.GEMINI_API_KEY),
    });
  });

  // --- Chunked Video Upload & Compact MP3 Audio Extraction ---
  const MAX_VIDEO_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB max video size
  const CHUNK_SIZE_BYTES = 16 * 1024 * 1024; // 16 MB chunks (safely below Cloud Run's 32 MB limit)
  const MAX_INLINE_AUDIO_BYTES = 14 * 1024 * 1024; // Return base64 directly if <= 14 MB (~40 min at 48kbps MP3)
  const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  interface UploadSession {
    id: string;
    inputPath: string;
    fileName: string;
    totalSize: number;
    receivedBytes: number;
    nextChunkIndex: number;
    createdAt: number;
    writeChain: Promise<void>;
  }

  interface StoredAudio {
    id: string;
    filePath: string;
    mimeType: string;
    createdAt: number;
  }

  const uploadSessions = new Map<string, UploadSession>();
  const storedAudios = new Map<string, StoredAudio>();

  // Periodic cleanup for abandoned uploads and expired extracted audio files
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of uploadSessions.entries()) {
      if (now - session.createdAt > SESSION_TTL_MS) {
        uploadSessions.delete(id);
        fs.promises.unlink(session.inputPath).catch(() => {});
      }
    }
    for (const [id, audio] of storedAudios.entries()) {
      if (now - audio.createdAt > SESSION_TTL_MS) {
        storedAudios.delete(id);
        fs.promises.unlink(audio.filePath).catch(() => {});
      }
    }
  }, 10 * 60 * 1000);
  if (typeof cleanupTimer.unref === "function") cleanupTimer.unref();

  async function extractCompactMp3FromVideo(inputPath: string) {
    const info = await probeMediaInfo(inputPath);
    if (!info.hasAudio) {
      const err: any = new Error("No audio track was found in this video. Please upload a video that contains audio.");
      err.statusCode = 422;
      throw err;
    }

    const audioId = crypto.randomUUID();
    const outputPath = path.join(os.tmpdir(), `voxgen-audio-${audioId}.mp3`);
    // 16 kHz mono MP3: ~0.36 MB/min at 48k, ~0.24 MB/min at 32k (clear for speech transcription)
    const sampleRate = 16000;
    const bitrate = info.durationSeconds > 30 * 60 ? "32k" : "48k";

    try {
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-i", inputPath,
          "-vn",
          "-ac", "1",
          "-ar", String(sampleRate),
          "-c:a", "libmp3lame",
          "-b:a", bitrate,
          outputPath,
        ],
        { timeout: 1200000, maxBuffer: 10 * 1024 * 1024 }
      );

      const stats = await fs.promises.stat(outputPath);
      if (!stats.size || stats.size < 128) {
        const err: any = new Error("Extracted audio track is empty. Please verify this video contains audible sound.");
        err.statusCode = 422;
        throw err;
      }

      const outInfo = info.durationSeconds > 0 ? info : await probeMediaInfo(outputPath);
      const durationSeconds = outInfo.durationSeconds > 0 ? outInfo.durationSeconds : 0;

      storedAudios.set(audioId, {
        id: audioId,
        filePath: outputPath,
        mimeType: "audio/mp3",
        createdAt: Date.now(),
      });

      const responsePayload: Record<string, any> = {
        audioId,
        mimeType: "audio/mp3",
        fileExtension: "mp3",
        durationSeconds,
        sampleRate,
        sizeBytes: stats.size,
        audioStreamUrl: `/api/extracted-audio/${audioId}`,
      };

      if (stats.size <= MAX_INLINE_AUDIO_BYTES) {
        const audioBuffer = await fs.promises.readFile(outputPath);
        responsePayload.audioBase64 = audioBuffer.toString("base64");
      }

      return responsePayload;
    } catch (err) {
      fs.promises.unlink(outputPath).catch(() => {});
      throw err;
    }
  }

  function handleExtractionError(err: any, res: express.Response) {
    console.error("Audio extraction error:", err);
    const statusCode = err?.statusCode || 500;
    const rawMsg = String(err?.stderr || err?.message || "");
    if (rawMsg.includes("does not contain any stream") || rawMsg.includes("Output file does not contain")) {
      return res.status(422).json({
        error: "No audio track was found in this video. Please upload a video with sound.",
      });
    }
    if (statusCode === 413 || statusCode === 400 || statusCode === 422 || statusCode === 404) {
      return res.status(statusCode).json({ error: err.message });
    }
    return res.status(500).json({
      error: "Failed to extract audio from this video. Please try MP4, MOV, or WebM format.",
    });
  }

  // Step 1: Initialize a chunked video upload session
  app.post("/api/extract-audio/init", (req, res) => {
    const { fileName, fileSize, contentType } = req.body || {};
    const sizeNum = Number(fileSize) || 0;
    if (sizeNum <= 0) {
      return res.status(400).json({ error: "Invalid or empty video file." });
    }
    if (sizeNum > MAX_VIDEO_BYTES) {
      return res.status(413).json({
        error: "Video file is too large (max 10 GB). Please trim or compress the video first.",
      });
    }

    const uploadId = crypto.randomUUID();
    const ext = getSafeVideoExtension(typeof fileName === "string" ? fileName : undefined, contentType);
    const inputPath = path.join(os.tmpdir(), `voxgen-in-${uploadId}${ext}`);

    uploadSessions.set(uploadId, {
      id: uploadId,
      inputPath,
      fileName: typeof fileName === "string" ? fileName : `video${ext}`,
      totalSize: sizeNum,
      receivedBytes: 0,
      nextChunkIndex: 0,
      createdAt: Date.now(),
      writeChain: Promise.resolve(),
    });

    return res.json({ uploadId, chunkSize: CHUNK_SIZE_BYTES });
  });

  // Step 2: Receive a single raw binary chunk (16 MB default) and append to temp file
  app.post("/api/extract-audio/chunk", async (req, res) => {
    const uploadId = String(req.headers["x-upload-id"] || "");
    const chunkIndex = parseInt(String(req.headers["x-chunk-index"] || "0"), 10);

    if (!UUID_RE.test(uploadId) || !uploadSessions.has(uploadId)) {
      return res.status(404).json({ error: "Upload session expired or not found. Please try again." });
    }

    const session = uploadSessions.get(uploadId)!;
    if (isNaN(chunkIndex) || chunkIndex !== session.nextChunkIndex) {
      return res.status(400).json({ error: "Out-of-order upload chunk received. Please retry the upload." });
    }

    const MAX_CHUNK_BYTES = 24 * 1024 * 1024; // Safety cap per chunk
    try {
      await new Promise<void>((resolve, reject) => {
        let chunkBytes = 0;
        let finished = false;
        const writeStream = fs.createWriteStream(session.inputPath, { flags: "a" });

        const fail = (err: Error) => {
          if (finished) return;
          finished = true;
          writeStream.destroy();
          reject(err);
        };

        req.on("data", (buf: Buffer) => {
          chunkBytes += buf.length;
          if (chunkBytes > MAX_CHUNK_BYTES || session.receivedBytes + chunkBytes > MAX_VIDEO_BYTES) {
            fail(Object.assign(new Error("Upload exceeds allowed file size limit (10 GB)."), { statusCode: 413 }));
            req.destroy();
          }
        });

        req.on("error", fail);
        writeStream.on("error", fail);
        writeStream.on("finish", () => {
          if (finished) return;
          finished = true;
          session.receivedBytes += chunkBytes;
          session.nextChunkIndex += 1;
          resolve();
        });

        req.pipe(writeStream);
      });

      return res.json({ ok: true, receivedBytes: session.receivedBytes });
    } catch (err: any) {
      uploadSessions.delete(uploadId);
      fs.promises.unlink(session.inputPath).catch(() => {});
      return handleExtractionError(err, res);
    }
  });

  // Step 3: Finalize chunked upload and extract compact MP3 audio using ffmpeg
  app.post("/api/extract-audio/complete", async (req, res) => {
    const uploadId = String(req.body?.uploadId || "");
    if (!UUID_RE.test(uploadId) || !uploadSessions.has(uploadId)) {
      return res.status(404).json({ error: "Upload session expired or not found. Please try again." });
    }

    const session = uploadSessions.get(uploadId)!;
    uploadSessions.delete(uploadId);

    try {
      if (session.receivedBytes === 0) {
        return res.status(400).json({ error: "Uploaded video file was empty." });
      }
      const result = await extractCompactMp3FromVideo(session.inputPath);
      return res.json(result);
    } catch (err: any) {
      return handleExtractionError(err, res);
    } finally {
      fs.promises.unlink(session.inputPath).catch(() => {});
    }
  });

  // Stream stored extracted audio back to browser for preview/download
  app.get("/api/extracted-audio/:audioId", (req, res) => {
    const { audioId } = req.params;
    if (!UUID_RE.test(audioId)) {
      return res.status(400).json({ error: "Invalid audio ID" });
    }
    const stored = storedAudios.get(audioId);
    if (!stored || !fs.existsSync(stored.filePath)) {
      return res.status(404).json({ error: "Extracted audio expired or not found." });
    }
    res.setHeader("Content-Type", stored.mimeType);
    return res.sendFile(stored.filePath);
  });

  // Legacy single-request endpoint for small video files (now outputs compact MP3 too)
  app.post("/api/extract-audio", async (req, res) => {
    const tempId = crypto.randomUUID();
    const rawFileNameHeader = req.headers["x-file-name"];
    const decodedFileName =
      typeof rawFileNameHeader === "string"
        ? (() => {
            try {
              return decodeURIComponent(rawFileNameHeader);
            } catch {
              return rawFileNameHeader;
            }
          })()
        : undefined;
    const ext = getSafeVideoExtension(decodedFileName, req.headers["content-type"]);
    const inputPath = path.join(os.tmpdir(), `voxgen-in-${tempId}${ext}`);

    try {
      const contentLengthHeader = req.headers["content-length"];
      const declaredLength = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
      if (!isNaN(declaredLength) && declaredLength > MAX_VIDEO_BYTES) {
        return res.status(413).json({
          error: "Video file is too large (max 10 GB). Please trim or compress the video first.",
        });
      }

      await new Promise<void>((resolve, reject) => {
        let received = 0;
        let finished = false;
        const writeStream = fs.createWriteStream(inputPath);

        const fail = (err: Error) => {
          if (finished) return;
          finished = true;
          writeStream.destroy();
          reject(err);
        };

        req.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > MAX_VIDEO_BYTES) {
            fail(Object.assign(new Error("Video file exceeds 10 GB limit."), { statusCode: 413 }));
            req.destroy();
          }
        });

        req.on("error", fail);
        writeStream.on("error", fail);
        writeStream.on("finish", () => {
          if (finished) return;
          finished = true;
          if (received === 0) {
            reject(Object.assign(new Error("Uploaded video file was empty."), { statusCode: 400 }));
            return;
          }
          resolve();
        });

        req.pipe(writeStream);
      });

      const result = await extractCompactMp3FromVideo(inputPath);
      return res.json(result);
    } catch (err: any) {
      return handleExtractionError(err, res);
    } finally {
      fs.promises.unlink(inputPath).catch(() => {});
    }
  });

  const MIN_SCENE_SECONDS = 3;
  const MAX_SCENE_SECONDS = 7;
  const TARGET_SCENE_SECONDS = 5;
  const MAX_SCENES_PER_BATCH = 25;

  const SHOT_VARIATIONS = [
    { label: "Wide establishing shot", promptSuffix: "wide establishing shot, expansive environment framing, rich depth of field" },
    { label: "Medium tracking shot", promptSuffix: "medium tracking shot, dynamic subject movement, natural cinematic framing" },
    { label: "Close-up detail shot", promptSuffix: "tight close-up shot, expressive focal detail, shallow depth of field, dramatic rim lighting" },
    { label: "Low-angle dramatic shot", promptSuffix: "low-angle heroic perspective, layered foreground interest, moody directional light" },
    { label: "Over-the-shoulder view", promptSuffix: "over-the-shoulder cinematic perspective, authentic storytelling composition, soft bokeh background" },
    { label: "Overhead atmospheric angle", promptSuffix: "high-angle bird's-eye view, balanced geometric composition, cinematic color grading" },
  ];

  function splitTextIntoChunks(text: string, chunkCount: number): string[] {
    const clean = (text || "").trim().replace(/\s+/g, " ");
    if (chunkCount <= 1) return [clean];
    if (!clean) return Array(chunkCount).fill("");

    const words = clean.split(" ");
    if (words.length < chunkCount) {
      return Array.from({ length: chunkCount }, (_, i) => (i === 0 ? clean : "..."));
    }

    const chunks: string[] = [];
    const baseWords = Math.floor(words.length / chunkCount);
    let extra = words.length % chunkCount;
    let cursor = 0;

    for (let i = 0; i < chunkCount; i++) {
      const take = baseWords + (extra > 0 ? 1 : 0);
      if (extra > 0) extra--;
      chunks.push(words.slice(cursor, cursor + take).join(" "));
      cursor += take;
    }
    return chunks;
  }

  function enforceStrictSceneDurations(rawScenes: any[], targetTotalSeconds: number): any[] {
    const cleaned = rawScenes.filter((s) => s && typeof s === "object");
    if (cleaned.length === 0) return [];

    // Guard ultra-short videos (<6s)
    if (targetTotalSeconds < MIN_SCENE_SECONDS * 2) {
      const single = cleaned[0];
      return [{
        ...single,
        scene_number: 1,
        duration_seconds: Math.max(1, targetTotalSeconds),
      }];
    }

    // Step 1: Compute proportional target duration per raw scene
    const rawWeights = cleaned.map((s) => {
      const d = Number(s.duration_seconds);
      if (!isNaN(d) && d > 0) return d;
      const wc = String(s.narration || "").trim().split(/\s+/).filter(Boolean).length;
      return Math.max(3, wc > 0 ? wc / 2.5 : TARGET_SCENE_SECONDS);
    });
    const weightSum = rawWeights.reduce((a, b) => a + b, 0) || cleaned.length;

    // Step 2: Split any scene whose allocated time exceeds MAX_SCENE_SECONDS (7s)
    const expanded: any[] = [];
    cleaned.forEach((scene, idx) => {
      const allocSecs = (rawWeights[idx] / weightSum) * targetTotalSeconds;
      const splitCount = Math.max(1, Math.ceil(allocSecs / MAX_SCENE_SECONDS));

      if (splitCount === 1) {
        expanded.push({
          ...scene,
          duration_seconds: Math.min(MAX_SCENE_SECONDS, Math.max(MIN_SCENE_SECONDS, Math.round(allocSecs))),
        });
        return;
      }

      const narrationChunks = splitTextIntoChunks(String(scene.narration || ""), splitCount);
      const subBase = Math.floor(allocSecs / splitCount);
      let subRem = Math.round(allocSecs) - subBase * splitCount;

      for (let k = 0; k < splitCount; k++) {
        const variation = SHOT_VARIATIONS[(idx + k) % SHOT_VARIATIONS.length];
        const rawDur = subBase + (subRem > 0 ? 1 : 0);
        if (subRem > 0) subRem--;
        const safeDur = Math.min(MAX_SCENE_SECONDS, Math.max(MIN_SCENE_SECONDS, rawDur));

        const baseVisual = String(scene.visual_description || "").trim();
        const basePrompt = String(scene.image_prompt || "").trim();

        expanded.push({
          ...scene,
          duration_seconds: safeDur,
          narration: narrationChunks[k] || scene.narration || "",
          visual_description: baseVisual
            ? `${baseVisual} (${variation.label}, beat ${k + 1}/${splitCount}).`
            : `${variation.label} depicting this moment.`,
          image_prompt: basePrompt
            ? `${basePrompt}, ${variation.promptSuffix}`
            : `${variation.promptSuffix}`,
        });
      }
    });

    // Step 3: Ensure total scene count can represent targetTotalSeconds strictly inside [MIN, MAX]
    const minNeededScenes = Math.ceil(targetTotalSeconds / MAX_SCENE_SECONDS);
    while (expanded.length < minNeededScenes && expanded.length > 0) {
      // Split the scene with the longest narration (or first) into two distinct shots
      let splitIdx = 0;
      let maxLen = -1;
      expanded.forEach((s, i) => {
        const len = String(s.narration || "").length;
        if (len > maxLen) {
          maxLen = len;
          splitIdx = i;
        }
      });
      const target = expanded[splitIdx];
      const parts = splitTextIntoChunks(String(target.narration || ""), 2);
      const variation = SHOT_VARIATIONS[(splitIdx + 2) % SHOT_VARIATIONS.length];
      expanded.splice(
        splitIdx,
        1,
        {
          ...target,
          narration: parts[0],
          duration_seconds: Math.min(MAX_SCENE_SECONDS, Math.max(MIN_SCENE_SECONDS, Math.ceil((Number(target.duration_seconds) || 5) / 2))),
        },
        {
          ...target,
          narration: parts[1],
          duration_seconds: Math.min(MAX_SCENE_SECONDS, Math.max(MIN_SCENE_SECONDS, Math.floor((Number(target.duration_seconds) || 5) / 2))),
          visual_description: `${String(target.visual_description || "").trim()} (${variation.label}).`,
          image_prompt: `${String(target.image_prompt || "").trim()}, ${variation.promptSuffix}`,
        }
      );
    }

    // If too many scenes so average < MIN_SCENE_SECONDS (3s), merge adjacent shortest pairs
    const maxAllowedScenes = Math.max(1, Math.floor(targetTotalSeconds / MIN_SCENE_SECONDS));
    while (expanded.length > maxAllowedScenes && expanded.length > 1) {
      const last = expanded.pop()!;
      const prev = expanded[expanded.length - 1];
      prev.narration = `${String(prev.narration || "").trim()} ${String(last.narration || "").trim()}`.trim();
    }

    // Step 4: Distribute exact integer targetTotalSeconds strictly keeping every scene in [3, 7]
    const n = expanded.length;
    const base = Math.max(MIN_SCENE_SECONDS, Math.min(MAX_SCENE_SECONDS, Math.floor(targetTotalSeconds / n)));
    expanded.forEach((s) => {
      s.duration_seconds = base;
    });
    let diff = targetTotalSeconds - base * n;
    let guard = 0;
    while (diff !== 0 && guard < n * 20) {
      const i = guard % n;
      if (diff > 0 && expanded[i].duration_seconds < MAX_SCENE_SECONDS) {
        expanded[i].duration_seconds += 1;
        diff--;
      } else if (diff < 0 && expanded[i].duration_seconds > MIN_SCENE_SECONDS) {
        expanded[i].duration_seconds -= 1;
        diff++;
      }
      guard++;
    }

    // Final hard clamp & sequential numbering
    return expanded.map((scene, index) => ({
      ...scene,
      scene_number: index + 1,
      duration_seconds: Math.min(MAX_SCENE_SECONDS, Math.max(MIN_SCENE_SECONDS, Number(scene.duration_seconds) || TARGET_SCENE_SECONDS)),
    }));
  }

  // Process voice audio, video-extracted audio, or text script into structured scenes
  app.post("/api/process-script", async (req, res) => {
    try {
      const customKey = req.headers["x-goog-api-key"] as string | undefined;
      const { ai } = getGeminiClient(customKey);
      const { input, isAudio, config, sourceType, sourceFileName, audioId } = req.body;

      if (!input && !audioId) {
        return res.status(400).json({ error: "Missing input content" });
      }

      const rawMinutes = parseFloat(config?.durationMinutes);
      const durationMinutes = (!isNaN(rawMinutes) && rawMinutes > 0) ? rawMinutes : 1;
      const targetTotalSeconds = Math.max(10, Math.round(durationMinutes * 60));

      // Strict pacing: EVERY scene must be between 3 and 7 seconds (avg ~5s).
      // Never cap total scenes at 50 — otherwise long videos stretch single scenes to 20s+!
      const targetSceneCount = Math.max(2, Math.round(targetTotalSeconds / TARGET_SCENE_SECONDS));

      const styleDescription = config?.customStyle?.prompt
        ? `Custom Style Prompt: ${config.customStyle.prompt}`
        : `Visual Style: ${config?.style || "Cinematic"}`;

      const sceneSchema = {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          total_duration: { type: Type.STRING },
          scenes: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                scene_number: { type: Type.NUMBER },
                duration_seconds: { type: Type.NUMBER },
                narration: { type: Type.STRING },
                visual_description: { type: Type.STRING },
                image_prompt: { type: Type.STRING },
              },
              required: [
                "scene_number",
                "duration_seconds",
                "narration",
                "visual_description",
                "image_prompt",
              ],
            },
          },
        },
        required: ["title", "total_duration", "scenes"],
      };

      const buildStyleRefPart = () => {
        if (!config?.customStyle?.referenceImage) return null;
        let cleanB64 = config.customStyle.referenceImage;
        if (cleanB64.includes(",")) {
          cleanB64 = cleanB64.split(",")[1];
        }
        return {
          inlineData: {
            data: cleanB64,
            mimeType: "image/png",
          },
        };
      };

      // Resolve media part once if audio/video is attached
      let mediaPart: any = null;
      let uploadedGeminiFileName: string | null = null;

      if (isAudio && typeof audioId === "string" && UUID_RE.test(audioId)) {
        const stored = storedAudios.get(audioId);
        if (!stored || !fs.existsSync(stored.filePath)) {
          return res.status(404).json({ error: "Extracted audio session expired. Please re-upload your video." });
        }
        const stat = await fs.promises.stat(stored.filePath);
        if (stat.size > 14 * 1024 * 1024) {
          let uploaded = await ai.files.upload({
            file: stored.filePath,
            config: { mimeType: stored.mimeType || "audio/mp3" },
          });
          let attempts = 0;
          while (uploaded.state === "PROCESSING" && attempts < 30 && uploaded.name) {
            await new Promise((r) => setTimeout(r, 2000));
            uploaded = await ai.files.get({ name: uploaded.name });
            attempts++;
          }
          if (uploaded.state === "FAILED" || !uploaded.uri) {
            throw new Error("Gemini failed to process the long audio file. Please try a shorter clip.");
          }
          uploadedGeminiFileName = uploaded.name || null;
          mediaPart = {
            fileData: {
              fileUri: uploaded.uri,
              mimeType: uploaded.mimeType || stored.mimeType || "audio/mp3",
            },
          };
        } else {
          const audioBuf = await fs.promises.readFile(stored.filePath);
          mediaPart = {
            inlineData: {
              data: audioBuf.toString("base64"),
              mimeType: stored.mimeType || "audio/mp3",
            },
          };
        }
      } else if (isAudio && typeof input === "object" && input.data) {
        mediaPart = {
          inlineData: {
            data: input.data,
            mimeType: input.mimeType || "audio/mp3",
          },
        };
      }

      const styleRefPart = buildStyleRefPart();
      let generatedTitle = "";
      let collectedScenes: any[] = [];

      try {
        if (targetSceneCount <= MAX_SCENES_PER_BATCH) {
          // Fast single-pass generation for short videos (~2 min or less)
          const prompt = `
You are an expert film director and storyboard creator.
The user wants a complete, fast-paced scene-by-scene storyboard and script for a video.

CRITICAL SCENE TIMING & COUNT REQUIREMENT (MANDATORY):
- Target Total Duration: EXACTLY ${durationMinutes} minute(s) (${targetTotalSeconds} seconds total).
- You MUST generate EXACTLY ${targetSceneCount} distinct scenes (numbered sequentially 1 to ${targetSceneCount}).
- EVERY single scene's duration_seconds MUST be between ${MIN_SCENE_SECONDS} and ${MAX_SCENE_SECONDS} seconds (average ~${TARGET_SCENE_SECONDS} seconds).
- NEVER assign more than ${MAX_SCENE_SECONDS} seconds to any single scene! Frequent visual cuts keep viewers engaged.
- The sum of duration_seconds across all ${targetSceneCount} scenes MUST total approximately ${targetTotalSeconds} seconds.

CREATIVE SCRIPTING & PROMPT GUIDELINES:
1. ${
            sourceType === "video"
              ? `The attached audio was extracted from an uploaded video file${sourceFileName ? ` ("${sourceFileName}")` : ""}. Transcribe all spoken words accurately, remove filler words and long pauses, and distribute the narrative smoothly across all ${targetSceneCount} scenes in order.`
              : isAudio
              ? "Transcribe the audio accurately, eliminate filler words, and distribute the narrative smoothly across all scenes."
              : "Fully flesh out the story, narrative arc, intro, progression, climax, and resolution from the user input into a complete script that fills the entire requested duration."
          }
2. Narration: Spoken voiceover for each scene. Keep pacing realistic (~8-15 spoken words per scene).
3. Visual Description: Clear, distinct cinematic explanation of what is happening on screen in this scene (vary shot types across scenes).
4. Image Prompt: A standalone, richly detailed professional prompt for text-to-image AI generation models.
   - Must strictly embody the visual style: ${styleDescription}.
   - Detail the composition, camera shot type (wide, medium, close-up, drone, over-the-shoulder, etc.), subject, lighting, mood, color palette, and atmospheric textures.
${styleRefPart ? "5. Reference image provided: ensure prompts and descriptions stay true to its specific style and visual motifs." : ""}

Return valid JSON adhering to the schema. Ensure the "scenes" array contains all ${targetSceneCount} scenes.
`;
          const parts: any[] = [{ text: prompt }];
          if (mediaPart) parts.push(mediaPart);
          else if (typeof input === "string") parts.push({ text: input });
          if (styleRefPart) parts.push(styleRefPart);

          const response = await withRetry(() =>
            ai.models.generateContent({
              model: "gemini-3.1-flash-lite",
              contents: [{ parts }],
              config: {
                responseMimeType: "application/json",
                responseSchema: sceneSchema,
              },
            })
          );
          const parsed = JSON.parse(response.text || "{}");
          generatedTitle = parsed.title || "";
          collectedScenes = Array.isArray(parsed.scenes) ? parsed.scenes : [];
        } else {
          // Batched generation for longer videos (>2 min) so Gemini never truncates
          // and every single scene stays strictly 3-7 seconds!
          let fullText = typeof input === "string" ? input.trim() : "";

          if (mediaPart) {
            const transcriptRes = await withRetry(() =>
              ai.models.generateContent({
                model: "gemini-3.1-flash-lite",
                contents: [{
                  parts: [
                    {
                      text: `Transcribe all spoken narration from this audio accurately in order. Clean up filler words (um, uh, like) and preserve the full meaning and every important detail without summarizing. Also provide a short compelling title.`,
                    },
                    mediaPart,
                  ],
                }],
                config: {
                  responseMimeType: "application/json",
                  responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                      title: { type: Type.STRING },
                      transcript: { type: Type.STRING },
                    },
                    required: ["title", "transcript"],
                  },
                },
              })
            );
            const tParsed = JSON.parse(transcriptRes.text || "{}");
            generatedTitle = tParsed.title || "";
            fullText = String(tParsed.transcript || "").trim();
          }

          const batchCount = Math.ceil(targetSceneCount / MAX_SCENES_PER_BATCH);
          const textBatches = splitTextIntoChunks(fullText, batchCount);
          const batchJobs: Array<{ batchIndex: number; count: number; seconds: number; text: string }> = [];

          let remainingScenes = targetSceneCount;
          let remainingSeconds = targetTotalSeconds;
          for (let b = 0; b < batchCount; b++) {
            const count = b === batchCount - 1
              ? remainingScenes
              : Math.min(MAX_SCENES_PER_BATCH, Math.ceil(remainingScenes / (batchCount - b)));
            const seconds = b === batchCount - 1
              ? remainingSeconds
              : Math.round((count / targetSceneCount) * targetTotalSeconds);
            remainingScenes -= count;
            remainingSeconds -= seconds;
            batchJobs.push({
              batchIndex: b,
              count,
              seconds,
              text: textBatches[b] || fullText,
            });
          }

          const batchResults: any[][] = new Array(batchCount);
          // Process 2 batches at a time for speed while staying gentle on rate limits
          const CONCURRENCY = 2;
          for (let i = 0; i < batchJobs.length; i += CONCURRENCY) {
            const slice = batchJobs.slice(i, i + CONCURRENCY);
            await Promise.all(
              slice.map(async (job) => {
                const batchPrompt = `
You are an expert film director and storyboard creator working on PART ${job.batchIndex + 1} of ${batchCount} of a longer video.

CRITICAL SCENE TIMING & COUNT REQUIREMENT (MANDATORY):
- This part covers approximately ${job.seconds} seconds of the video.
- You MUST generate EXACTLY ${job.count} distinct scenes.
- EVERY single scene's duration_seconds MUST be between ${MIN_SCENE_SECONDS} and ${MAX_SCENE_SECONDS} seconds (average ~${TARGET_SCENE_SECONDS} seconds).
- NEVER assign more than ${MAX_SCENE_SECONDS} seconds to any scene! Change visuals every 3-7 seconds.
- Keep shot compositions varied across consecutive scenes (wide, medium, close-up, low-angle, over-the-shoulder, drone, etc.).

SCRIPT / TRANSCRIPT FOR PART ${job.batchIndex + 1}:
"""
${job.text}
"""

GUIDELINES:
1. ${fullText ? "Cover the entire transcript segment faithfully in order across all " + job.count + " scenes." : "Create rich, engaging sequential scenes advancing the story."}
2. Narration: Spoken voiceover (~8-15 words per 5-second scene).
3. Visual Description: Clear, vivid description of what appears on screen.
4. Image Prompt: Standalone, richly detailed text-to-image prompt strictly matching: ${styleDescription}.
${styleRefPart ? "5. Reference image provided: stay faithful to its visual style and motifs." : ""}

Return valid JSON adhering to the schema. Ensure "scenes" has EXACTLY ${job.count} scenes.
`;
                const parts: any[] = [{ text: batchPrompt }];
                if (styleRefPart) parts.push(styleRefPart);

                const resBatch = await withRetry(() =>
                  ai.models.generateContent({
                    model: "gemini-3.1-flash-lite",
                    contents: [{ parts }],
                    config: {
                      responseMimeType: "application/json",
                      responseSchema: sceneSchema,
                    },
                  })
                );
                const parsedBatch = JSON.parse(resBatch.text || "{}");
                if (job.batchIndex === 0 && parsedBatch.title && !generatedTitle) {
                  generatedTitle = String(parsedBatch.title).replace(/\s*[:\-–—]?\s*part\s*1\b/i, "").trim();
                }
                batchResults[job.batchIndex] = Array.isArray(parsedBatch.scenes) ? parsedBatch.scenes : [];
              })
            );
          }

          collectedScenes = batchResults.flat();
        }
      } finally {
        if (uploadedGeminiFileName) {
          ai.files.delete({ name: uploadedGeminiFileName }).catch(() => {});
        }
      }

      // Hard mathematical guarantee: EVERY scene strictly 3–7 seconds!
      const finalScenes = enforceStrictSceneDurations(collectedScenes, targetTotalSeconds);
      const actualTotalSeconds = finalScenes.reduce((acc, s) => acc + (Number(s.duration_seconds) || 0), 0);

      return res.json({
        title: generatedTitle || (sourceFileName ? sourceFileName.replace(/\.[^/.]+$/, "") : "Generated Storyboard"),
        total_duration: String(actualTotalSeconds || targetTotalSeconds),
        scenes: finalScenes,
        sourceType: sourceType || (isAudio ? "audio" : "text"),
        sourceFileName: sourceFileName || undefined,
        config: { ...config, durationMinutes },
      });
    } catch (err: any) {
      const formatted = formatGeminiError(err);
      return res.status(formatted.code || 500).json({ error: formatted.message });
    }
  });

  // Regenerate visual description and prompt for an individual scene
  app.post("/api/regenerate-scene", async (req, res) => {
    try {
      const customKey = req.headers["x-goog-api-key"] as string | undefined;
      const { ai } = getGeminiClient(customKey);
      const { scene, config } = req.body;

      if (!scene) {
        return res.status(400).json({ error: "Missing scene data" });
      }

      const styleDescription = config?.customStyle?.prompt
        ? `Custom Style Prompt: ${config.customStyle.prompt}`
        : `Visual Style: ${config?.style || "Cinematic"}`;

      const prompt = `
        Regenerate the visual description and image prompt for the following video scene.
        The goal is to provide a fresh, creative, high-quality visual concept that strictly follows the requested style.
        
        Current Scene Narration: "${scene.narration || ""}"
        Visual Style: ${styleDescription}
        ${config?.customStyle?.referenceImage ? "A reference image for the style is provided. Ensure the visual description and image prompt match this aesthetic." : ""}

        Return the output in JSON format adhering to the schema.
      `;

      const parts: any[] = [{ text: prompt }];

      if (config?.customStyle?.referenceImage) {
        let cleanB64 = config.customStyle.referenceImage;
        if (cleanB64.includes(",")) {
          cleanB64 = cleanB64.split(",")[1];
        }
        parts.push({
          inlineData: {
            data: cleanB64,
            mimeType: "image/png",
          },
        });
      }

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-3.1-flash-lite",
          contents: [{ parts }],
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                visual_description: { type: Type.STRING },
                image_prompt: { type: Type.STRING },
              },
              required: ["visual_description", "image_prompt"],
            },
          },
        })
      );

      const parsed = JSON.parse(response.text || "{}");
      return res.json(parsed);
    } catch (err: any) {
      const formatted = formatGeminiError(err);
      return res.status(formatted.code || 500).json({ error: formatted.message });
    }
  });

  // Generate image for a scene using Gemini image model
  app.post("/api/generate-image", async (req, res) => {
    try {
      const customKey = req.headers["x-goog-api-key"] as string | undefined;
      const { ai } = getGeminiClient(customKey);
      const { prompt, aspectRatio } = req.body;

      if (!prompt) {
        return res.status(400).json({ error: "Missing prompt" });
      }

      const safeRatio = normalizeAspectRatio(aspectRatio);

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-3.1-flash-lite-image",
          contents: {
            parts: [{ text: prompt }],
          },
          config: {
            imageConfig: {
              aspectRatio: safeRatio,
            },
          },
        })
      );

      for (const part of response.candidates?.[0]?.content?.parts || []) {
        if (part.inlineData?.data) {
          const mime = part.inlineData.mimeType || "image/png";
          return res.json({
            image: `data:${mime};base64,${part.inlineData.data}`,
          });
        }
      }

      return res.status(500).json({ error: "No image content returned by model" });
    } catch (err: any) {
      const formatted = formatGeminiError(err);
      return res.status(formatted.code || 500).json({ error: formatted.message });
    }
  });

  // Generate video from an image using Veo
  app.post("/api/generate-video", async (req, res) => {
    try {
      const customKey = req.headers["x-goog-api-key"] as string | undefined;
      const { ai, apiKey } = getGeminiClient(customKey);
      const { imageB64, prompt, aspectRatio } = req.body;

      if (!imageB64) {
        return res.status(400).json({ error: "Missing image data" });
      }

      const cleanB64 = imageB64.includes(",") ? imageB64.split(",")[1] : imageB64;
      const veoAspectRatio = aspectRatio === "9:16" ? "9:16" : "16:9";

      let operation = await ai.models.generateVideos({
        model: "veo-3.1-lite-generate-preview",
        prompt: prompt || "A smooth cinematic camera motion bringing this scene to life",
        image: {
          imageBytes: cleanB64,
          mimeType: "image/png",
        },
        config: {
          numberOfVideos: 1,
          resolution: "720p",
          aspectRatio: veoAspectRatio,
        },
      });

      // Poll until done or timeout (max 3 minutes)
      const startTime = Date.now();
      while (!operation.done) {
        if (Date.now() - startTime > 180000) {
          throw new Error("Video generation timed out after 3 minutes");
        }
        await new Promise((resolve) => setTimeout(resolve, 5000));
        operation = await ai.operations.getVideosOperation({ operation });
      }

      const downloadUri = operation.response?.generatedVideos?.[0]?.video?.uri;
      if (!downloadUri) {
        throw new Error("Video generation completed but no video URI was returned");
      }

      // Download the video bytes using server-side credentials
      const videoFetch = await fetch(downloadUri, {
        method: "GET",
        headers: {
          "x-goog-api-key": apiKey,
        },
      });

      if (!videoFetch.ok) {
        throw new Error(`Failed to download video stream from Google storage (${videoFetch.status})`);
      }

      const arrayBuffer = await videoFetch.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      const dataUrl = `data:video/mp4;base64,${buffer.toString("base64")}`;

      return res.json({ videoUrl: dataUrl });
    } catch (err: any) {
      const formatted = formatGeminiError(err);
      return res.status(formatted.code || 500).json({ error: formatted.message });
    }
  });

  // Vite middleware for development or static serving for production
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true, host: "0.0.0.0", port: PORT },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
