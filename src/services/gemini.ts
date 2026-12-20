import { ScriptData, VideoConfig } from "../types";

async function postJson(endpoint: string, body: any): Promise<any> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    let errorDetail = "API request failed";
    try {
      const errJson = await response.json();
      if (errJson.error) {
        errorDetail = errJson.error;
      }
    } catch {
      errorDetail = `${response.status} ${response.statusText}`;
    }
    throw new Error(errorDetail);
  }

  return response.json();
}

async function extractErrorMessage(response: Response, fallback: string): Promise<string> {
  if (response.status === 413) {
    return "File payload exceeded server upload limit (413). Please try a smaller file or shorter video.";
  }
  try {
    const errJson = await response.json();
    if (errJson?.error) return errJson.error;
  } catch {
    // Non-JSON response body (e.g., proxy HTML error page)
  }
  return response.statusText ? `${response.status} ${response.statusText}` : `${fallback} (HTTP ${response.status})`;
}

export const processVoiceOrText = async (
  input: string | { data: string; mimeType: string } | null,
  isAudio: boolean,
  config: VideoConfig,
  sourceType?: "audio" | "video" | "text",
  sourceFileName?: string,
  audioId?: string
): Promise<ScriptData> => {
  return postJson("/api/process-script", {
    input: audioId ? undefined : input,
    audioId,
    isAudio,
    config,
    sourceType,
    sourceFileName,
  });
};

export interface ServerExtractedAudio {
  audioId?: string;
  audioBase64?: string;
  audioStreamUrl?: string;
  mimeType: string;
  fileExtension?: "mp3" | "wav";
  durationSeconds: number;
  sampleRate: number;
  sizeBytes: number;
}

export const extractAudioFromVideoChunked = async (
  file: File,
  onProgress?: (stage: string) => void
): Promise<ServerExtractedAudio> => {
  onProgress?.("Preparing chunked video upload...");
  const initRes = await fetch("/api/extract-audio/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileName: file.name,
      fileSize: file.size,
      contentType: file.type || "application/octet-stream",
    }),
  });

  if (!initRes.ok) {
    throw new Error(await extractErrorMessage(initRes, "Failed to initialize video upload"));
  }

  const { uploadId, chunkSize } = (await initRes.json()) as {
    uploadId: string;
    chunkSize: number;
  };
  const effectiveChunkSize = Math.max(256 * 1024, chunkSize || 16 * 1024 * 1024);
  const totalChunks = Math.ceil(file.size / effectiveChunkSize);
  const totalMb = (file.size / (1024 * 1024)).toFixed(0);

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const start = chunkIndex * effectiveChunkSize;
    const end = Math.min(file.size, start + effectiveChunkSize);
    const chunk = file.slice(start, end);
    const pct = Math.round((end / file.size) * 100);
    const uploadedMb = (end / (1024 * 1024)).toFixed(0);
    onProgress?.(`Uploading video for audio extraction (${pct}% · ${uploadedMb} / ${totalMb} MB)...`);

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        const chunkRes = await fetch("/api/extract-audio/chunk", {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Upload-Id": uploadId,
            "X-Chunk-Index": String(chunkIndex),
          },
          body: chunk,
        });

        if (!chunkRes.ok) {
          const msg = await extractErrorMessage(chunkRes, "Video upload failed");
          // Do not retry non-transient 4xx errors
          if (chunkRes.status >= 400 && chunkRes.status < 500 && chunkRes.status !== 408 && chunkRes.status !== 429) {
            throw new Error(msg);
          }
          throw new Error(msg);
        }
        lastErr = null;
        break;
      } catch (err: any) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        const isClientErr = /400|404|413|422|Out-of-order|expired/i.test(lastErr.message);
        if (attempt < 2 && !isClientErr) {
          onProgress?.(`Retrying chunk ${chunkIndex + 1}/${totalChunks}...`);
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw lastErr;
      }
    }
  }

  onProgress?.("Extracting compact MP3 audio track...");
  const completeRes = await fetch("/api/extract-audio/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uploadId }),
  });

  if (!completeRes.ok) {
    throw new Error(await extractErrorMessage(completeRes, "Failed to extract audio from video"));
  }

  return completeRes.json();
};

export const extractAudioFromVideoServer = async (
  file: File
): Promise<ServerExtractedAudio> => {
  return extractAudioFromVideoChunked(file);
};

export const regenerateSceneDetails = async (
  scene: any,
  config: VideoConfig
): Promise<{ visual_description: string; image_prompt: string }> => {
  return postJson("/api/regenerate-scene", {
    scene,
    config,
  });
};

export const generateImage = async (
  prompt: string,
  aspectRatio: string = "16:9"
): Promise<string> => {
  const result = await postJson("/api/generate-image", {
    prompt,
    aspectRatio,
  });
  if (!result.image) {
    throw new Error("No image data returned from server");
  }
  return result.image;
};

export const generateVideoFromImage = async (
  imageB64: string,
  prompt: string,
  aspectRatio: string = "16:9"
): Promise<string> => {
  const result = await postJson("/api/generate-video", {
    imageB64,
    prompt,
    aspectRatio,
  });
  if (!result.videoUrl) {
    throw new Error("No video URL returned from server");
  }
  return result.videoUrl;
};
