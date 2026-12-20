import React, { useRef, useState } from "react";
import {
  Video,
  AudioLines,
  Download,
  Sparkles,
  Loader2,
  X,
  Clock,
  CheckCircle2,
  Play,
  Pause,
  FileAudio,
} from "lucide-react";
import {
  ExtractedAudioResult,
  formatBytes,
  formatDuration,
} from "../lib/audioExtractor";
import { cn } from "../lib/utils";

interface VideoExtractorCardProps {
  videoPreviewUrl: string | null;
  extractedAudio: ExtractedAudioResult;
  isProcessing: boolean;
  processingLabel?: string;
  onGenerateStoryboard: () => void;
  onReset: () => void;
  onApplyVideoDuration: (minutes: string) => void;
  currentDurationMinutes: string;
}

export const VideoExtractorCard: React.FC<VideoExtractorCardProps> = ({
  videoPreviewUrl,
  extractedAudio,
  isProcessing,
  processingLabel,
  onGenerateStoryboard,
  onReset,
  onApplyVideoDuration,
  currentDurationMinutes,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);

  const duration = extractedAudio.durationSeconds || 1;
  const videoMinutes = Math.max(0.1, Number((duration / 60).toFixed(1)));
  const currentMinutesNum = parseFloat(currentDurationMinutes) || 0;
  const matchesVideoDuration = Math.abs(currentMinutesNum - videoMinutes) < 0.06;

  const progressRatio = Math.max(0, Math.min(1, currentTime / duration));
  const savedPct =
    extractedAudio.originalSizeBytes > 0
      ? Math.max(
          0,
          Math.round(
            (1 - extractedAudio.audioSizeBytes / extractedAudio.originalSizeBytes) * 100
          )
        )
      : 0;

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  };

  const handleSeekBar = (e: React.MouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * duration;
    setCurrentTime(ratio * duration);
  };

  const handleDownloadAudio = () => {
    const baseName = extractedAudio.fileName.replace(/\.[^/.]+$/, "") || "extracted-audio";
    const link = document.createElement("a");
    link.href = extractedAudio.audioObjectUrl;
    link.download = `${baseName}-audio.${extractedAudio.fileExtension || "mp3"}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="rounded-3xl glass border border-emerald-500/20 overflow-hidden relative">
      {/* Top status strip */}
      <div className="px-6 py-4 bg-emerald-500/5 border-b border-white/10 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
          <span className="text-xs font-mono uppercase tracking-widest text-emerald-400">
            Audio Extracted
          </span>
          <span className="text-zinc-600 hidden sm:inline">•</span>
          <span className="text-sm text-zinc-200 truncate max-w-[260px]" title={extractedAudio.fileName}>
            {extractedAudio.fileName}
          </span>
        </div>

        <button
          type="button"
          onClick={onReset}
          disabled={isProcessing}
          className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white px-2.5 py-1 rounded-lg hover:bg-white/10 transition-colors disabled:opacity-50"
        >
          <X className="w-3.5 h-3.5" />
          Change Video
        </button>
      </div>

      <div className="p-6 space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-center">
          {/* Compact video preview */}
          <div className="md:col-span-4">
            <div className="rounded-2xl overflow-hidden bg-black/60 border border-white/10 aspect-video relative flex items-center justify-center">
              {videoPreviewUrl ? (
                <video
                  src={videoPreviewUrl}
                  muted
                  playsInline
                  preload="metadata"
                  className="w-full h-full object-cover"
                />
              ) : (
                <Video className="w-8 h-8 text-zinc-600" />
              )}
              <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between text-[11px] font-mono">
                <span className="px-2 py-0.5 rounded-md bg-black/75 text-zinc-100 backdrop-blur-sm">
                  {formatDuration(extractedAudio.durationSeconds)}
                </span>
                {extractedAudio.width > 0 && extractedAudio.height > 0 && (
                  <span className="px-2 py-0.5 rounded-md bg-black/75 text-zinc-300 backdrop-blur-sm">
                    {extractedAudio.width}×{extractedAudio.height}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Extracted audio player & waveform */}
          <div className="md:col-span-8 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm text-zinc-200 font-medium">
                <FileAudio className="w-4 h-4 text-emerald-400" />
                <span>Extracted Audio Track ({(extractedAudio.fileExtension || "mp3").toUpperCase()})</span>
              </div>
              <div className="text-xs font-mono text-zinc-400">
                {formatBytes(extractedAudio.originalSizeBytes)} video →{" "}
                <span className="text-emerald-400">{formatBytes(extractedAudio.audioSizeBytes)}</span>
                {savedPct > 0 && <span className="text-zinc-500"> (-{savedPct}%)</span>}
              </div>
            </div>

            {/* Waveform scrubber */}
            <div className="p-3.5 rounded-2xl bg-black/40 border border-white/10 flex items-center gap-3">
              <button
                type="button"
                onClick={togglePlay}
                className="w-10 h-10 rounded-full bg-emerald-500 hover:bg-emerald-400 text-white flex items-center justify-center flex-shrink-0 transition-colors"
                title={isPlaying ? "Pause audio" : "Play extracted audio"}
              >
                {isPlaying ? (
                  <Pause className="w-4 h-4 fill-current" />
                ) : (
                  <Play className="w-4 h-4 fill-current ml-0.5" />
                )}
              </button>

              <div
                onClick={handleSeekBar}
                className="flex-1 h-12 flex items-center gap-[3px] cursor-pointer select-none"
                title="Click to scrub extracted audio"
              >
                {extractedAudio.peaks.map((peak, i) => {
                  const barRatio = i / Math.max(1, extractedAudio.peaks.length - 1);
                  const played = barRatio <= progressRatio;
                  return (
                    <div
                      key={i}
                      className={cn(
                        "flex-1 rounded-full transition-colors duration-100",
                        played ? "bg-emerald-400" : "bg-white/20 hover:bg-white/30"
                      )}
                      style={{ height: `${Math.max(14, Math.round(peak * 100))}%` }}
                    />
                  );
                })}
              </div>

              <span className="text-[11px] font-mono text-zinc-400 tabular-nums w-12 text-right flex-shrink-0">
                {formatDuration(currentTime)}
              </span>

              <audio
                ref={audioRef}
                src={extractedAudio.audioObjectUrl}
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onEnded={() => {
                  setIsPlaying(false);
                  setCurrentTime(0);
                }}
                onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                className="hidden"
              />
            </div>

            {/* Metadata + duration match */}
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-3 text-zinc-400 font-mono">
                <span className="flex items-center gap-1">
                  <AudioLines className="w-3.5 h-3.5 text-emerald-400" />
                  {Math.round(extractedAudio.sampleRate / 1000)} kHz Mono
                </span>
                <span className="flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" />
                  {formatDuration(extractedAudio.durationSeconds)} ({videoMinutes}m)
                </span>
              </div>

              {!matchesVideoDuration && (
                <button
                  type="button"
                  onClick={() => onApplyVideoDuration(String(videoMinutes))}
                  className="text-emerald-400 hover:text-emerald-300 underline underline-offset-4 font-medium transition-colors"
                >
                  Match target duration ({videoMinutes} min)
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Actions */}
        <div className="flex flex-col sm:flex-row gap-3 pt-2">
          <button
            type="button"
            onClick={handleDownloadAudio}
            disabled={isProcessing}
            className="flex items-center justify-center gap-2 px-5 py-3.5 rounded-2xl glass glass-hover text-sm font-medium text-zinc-200 disabled:opacity-50"
          >
            <Download className="w-4 h-4" />
            Download Audio (.{extractedAudio.fileExtension || "mp3"})
          </button>

          <button
            type="button"
            onClick={onGenerateStoryboard}
            disabled={isProcessing}
            className="flex-1 py-3.5 px-6 bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 disabled:cursor-not-allowed text-white rounded-2xl font-bold text-base shadow-xl shadow-emerald-500/20 transition-all flex items-center justify-center gap-2"
          >
            {isProcessing ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                {processingLabel || "Transcribing & Building Storyboard..."}
              </>
            ) : (
              <>
                <Sparkles className="w-5 h-5" />
                Generate Storyboard from Video Audio
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
