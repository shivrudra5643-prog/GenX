import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  X,
  Play,
  Pause,
  RotateCcw,
  Volume2,
  VolumeX,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
} from "lucide-react";
import { ScriptData } from "../types";
import { formatDuration } from "../lib/audioExtractor";
import { cn } from "../lib/utils";

interface StoryboardPreviewModalProps {
  scriptData: ScriptData;
  audioUrl: string | null;
  onClose: () => void;
}

export const StoryboardPreviewModal: React.FC<StoryboardPreviewModalProps> = ({
  scriptData,
  audioUrl,
  onClose,
}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [isMuted, setIsMuted] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lastTickRef = useRef<number | null>(null);

  const sceneRanges = useMemo(() => {
    let cursor = 0;
    return scriptData.scenes.map((scene) => {
      const dur = Math.max(1, Number(scene.duration_seconds) || 5);
      const start = cursor;
      cursor += dur;
      return { scene, start, end: cursor, duration: dur };
    });
  }, [scriptData.scenes]);

  const totalDuration = sceneRanges.length > 0 ? sceneRanges[sceneRanges.length - 1].end : 0;

  const activeIndex = useMemo(() => {
    const idx = sceneRanges.findIndex((r) => elapsed >= r.start && elapsed < r.end);
    if (idx !== -1) return idx;
    return Math.max(0, sceneRanges.length - 1);
  }, [sceneRanges, elapsed]);

  const activeRange = sceneRanges[activeIndex];
  const activeScene = activeRange?.scene;

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === " ") {
        e.preventDefault();
        setIsPlaying((p) => !p);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.muted = isMuted;
  }, [isMuted]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!isPlaying) {
      lastTickRef.current = null;
      audio?.pause();
      return;
    }

    if (audio && audioUrl) {
      if (Math.abs(audio.currentTime - elapsed) > 0.35 && elapsed < (audio.duration || Infinity)) {
        audio.currentTime = elapsed;
      }
      audio.play().catch(() => {});
    }

    let rafId = 0;
    const tick = (now: number) => {
      if (lastTickRef.current === null) {
        lastTickRef.current = now;
      }
      const deltaSec = (now - lastTickRef.current) / 1000;
      lastTickRef.current = now;

      setElapsed((prev) => {
        const next = prev + deltaSec;
        if (next >= totalDuration) {
          setIsPlaying(false);
          return totalDuration;
        }
        return next;
      });
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, totalDuration, audioUrl]);

  const seekTo = (time: number) => {
    const clamped = Math.max(0, Math.min(totalDuration, time));
    setElapsed(clamped);
    if (audioRef.current && audioUrl) {
      const target = Math.min(clamped, audioRef.current.duration || clamped);
      audioRef.current.currentTime = target;
    }
  };

  const handleRestart = () => {
    seekTo(0);
    setIsPlaying(true);
  };

  const handleTogglePlay = () => {
    if (elapsed >= totalDuration) {
      handleRestart();
    } else {
      setIsPlaying((p) => !p);
    }
  };

  const jumpScene = (delta: number) => {
    const nextIdx = Math.max(0, Math.min(sceneRanges.length - 1, activeIndex + delta));
    seekTo(sceneRanges[nextIdx].start);
  };

  const progressPct = totalDuration > 0 ? (elapsed / totalDuration) * 100 : 0;

  return (
    <div
      className="fixed inset-0 z-[100] bg-black/85 backdrop-blur-md flex items-center justify-center p-4 md:p-8"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl bg-zinc-950 border border-white/10 rounded-3xl overflow-hidden shadow-2xl flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-white/10 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-[10px] font-mono uppercase tracking-widest text-emerald-400">
              Storyboard Preview
            </p>
            <h3 className="text-lg font-serif italic font-semibold truncate">{scriptData.title}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-full hover:bg-white/10 text-zinc-400 hover:text-white transition-colors"
            title="Close preview"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Viewport */}
        <div className="relative flex-1 bg-black aspect-video min-h-[260px] flex items-center justify-center overflow-hidden">
          {activeScene?.generated_video ? (
            <video
              key={activeScene.scene_number}
              src={activeScene.generated_video}
              autoPlay
              loop
              muted
              playsInline
              className="w-full h-full object-cover"
            />
          ) : activeScene?.generated_image ? (
            <img
              key={activeScene.scene_number}
              src={activeScene.generated_image}
              alt={`Scene ${activeScene.scene_number}`}
              className={cn(
                "w-full h-full object-cover transition-transform duration-[6000ms] ease-linear",
                isPlaying ? "scale-105" : "scale-100"
              )}
            />
          ) : (
            <div className="max-w-xl px-8 text-center space-y-4">
              <div className="w-14 h-14 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center mx-auto">
                <ImageIcon className="w-7 h-7 text-zinc-500" />
              </div>
              <p className="text-xs font-mono uppercase tracking-widest text-zinc-500">
                Scene {activeScene?.scene_number} Visual Concept
              </p>
              <p className="text-sm text-zinc-300 italic leading-relaxed">
                "{activeScene?.visual_description}"
              </p>
            </div>
          )}

          {/* Scene badge */}
          <div className="absolute top-4 left-4 flex items-center gap-2">
            <span className="px-3 py-1 rounded-full bg-black/70 backdrop-blur-sm border border-white/10 text-xs font-mono text-white">
              Scene {String(activeScene?.scene_number || 1).padStart(2, "0")} /{" "}
              {String(scriptData.scenes.length).padStart(2, "0")}
            </span>
            {audioUrl && (
              <span className="px-2.5 py-1 rounded-full bg-emerald-500/20 backdrop-blur-sm border border-emerald-500/30 text-[10px] font-mono uppercase tracking-wider text-emerald-300">
                Audio Synced
              </span>
            )}
          </div>

          {/* Captions */}
          {activeScene?.narration && (
            <div className="absolute bottom-4 left-4 right-4 flex justify-center pointer-events-none">
              <div className="max-w-2xl px-5 py-2.5 rounded-2xl bg-black/75 backdrop-blur-md border border-white/10 text-center">
                <p className="text-sm md:text-base text-zinc-100 leading-snug">
                  {activeScene.narration}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Controls */}
        <div className="p-5 space-y-4 bg-zinc-950 border-t border-white/10">
          {/* Timeline bar with scene segments */}
          <div className="space-y-1.5">
            <div
              className="h-2.5 rounded-full bg-white/10 relative overflow-hidden cursor-pointer flex gap-[2px]"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                seekTo(ratio * totalDuration);
              }}
            >
              {sceneRanges.map((r, i) => (
                <div
                  key={r.scene.scene_number}
                  className={cn(
                    "h-full transition-colors",
                    i === activeIndex ? "bg-emerald-500/40" : "bg-white/10"
                  )}
                  style={{ width: `${(r.duration / Math.max(1, totalDuration)) * 100}%` }}
                />
              ))}
              <div
                className="absolute inset-y-0 left-0 bg-emerald-400 pointer-events-none transition-all duration-75"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-xs font-mono text-zinc-400">
              <span>{formatDuration(elapsed)}</span>
              <span>{formatDuration(totalDuration)}</span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleTogglePlay}
                className="w-11 h-11 rounded-full bg-emerald-500 hover:bg-emerald-400 text-white flex items-center justify-center transition-colors shadow-lg shadow-emerald-500/20"
                title={isPlaying ? "Pause" : "Play"}
              >
                {isPlaying ? (
                  <Pause className="w-5 h-5 fill-current" />
                ) : (
                  <Play className="w-5 h-5 fill-current ml-0.5" />
                )}
              </button>
              <button
                type="button"
                onClick={handleRestart}
                className="p-2.5 rounded-full hover:bg-white/10 text-zinc-300 transition-colors"
                title="Restart"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => jumpScene(-1)}
                disabled={activeIndex === 0}
                className="p-2.5 rounded-full hover:bg-white/10 text-zinc-300 disabled:opacity-30 transition-colors"
                title="Previous scene"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => jumpScene(1)}
                disabled={activeIndex >= sceneRanges.length - 1}
                className="p-2.5 rounded-full hover:bg-white/10 text-zinc-300 disabled:opacity-30 transition-colors"
                title="Next scene"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            {audioUrl && (
              <button
                type="button"
                onClick={() => setIsMuted((m) => !m)}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs text-zinc-300 transition-colors"
              >
                {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                {isMuted ? "Muted" : "Audio On"}
              </button>
            )}
          </div>
        </div>

        {audioUrl && <audio ref={audioRef} src={audioUrl} className="hidden" preload="auto" />}
      </div>
    </div>
  );
};
