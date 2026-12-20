import React, { useState, useCallback, useRef } from 'react';
import { useDropzone } from 'react-dropzone';
import { 
  Mic, 
  FileText, 
  Upload, 
  Sparkles, 
  Play, 
  Clock, 
  Image as ImageIcon, 
  Loader2, 
  CheckCircle2,
  ChevronRight,
  RefreshCw,
  Download,
  Images,
  Layers,
  Maximize,
  Plus,
  X,
  Copy,
  Check,
  Video,
  AudioLines
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import JSZip from 'jszip';
import { cn } from './lib/utils';
import { processVoiceOrText, generateImage, generateVideoFromImage, regenerateSceneDetails } from './services/gemini';
import { ScriptData, AspectRatio, VideoStyle, VideoConfig } from './types';
import { ExtractedAudioResult, extractAudioFromVideo, isVideoFile } from './lib/audioExtractor';
import { VideoExtractorCard } from './components/VideoExtractorCard';
import { StoryboardPreviewModal } from './components/StoryboardPreviewModal';

// Extend window for AI Studio
declare global {
  interface Window {
    aistudio: {
      hasSelectedApiKey: () => Promise<boolean>;
      openSelectKey: () => Promise<void>;
    };
  }
}

const ASPECT_RATIOS: AspectRatio[] = ["16:9", "9:16", "1:1", "4:3", "Custom"];
const VIDEO_STYLES: VideoStyle[] = ["Cinematic", "Realistic", "3D Render", "Anime", "Cyberpunk", "Minimalist", "Custom"];

export default function App() {
  const [inputType, setInputType] = useState<'audio' | 'video' | 'text'>('audio');
  const [textInput, setTextInput] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingLabel, setProcessingLabel] = useState<string>('');
  const [isExtractingAudio, setIsExtractingAudio] = useState(false);
  const [extractedAudio, setExtractedAudio] = useState<ExtractedAudioResult | null>(null);
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null);
  const [sourceAudioUrl, setSourceAudioUrl] = useState<string | null>(null);
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [scriptData, setScriptData] = useState<ScriptData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isZipping, setIsZipping] = useState(false);
  const [copiedSceneIndex, setCopiedSceneIndex] = useState<number | null>(null);

  // Configuration State
  const [durationMinutes, setDurationMinutes] = useState<string>("1");
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>("16:9");
  const [customAspectRatio, setCustomAspectRatio] = useState<string>("21:9");
  const [videoStyle, setVideoStyle] = useState<VideoStyle>("Cinematic");
  const [customStylePrompt, setCustomStylePrompt] = useState<string>("");
  const [customStyleImage, setCustomStyleImage] = useState<string | null>(null);

  const styleImageInputRef = useRef<HTMLInputElement>(null);

  const parsedDuration = parseFloat(durationMinutes) || 1;
  const totalSecondsEst = Math.max(10, Math.round(parsedDuration * 60));
  const estimatedScenes = Math.max(2, Math.round(totalSecondsEst / 5));

  const getVideoConfig = (): VideoConfig => {
    const config: VideoConfig = {
      durationMinutes: parseFloat(durationMinutes) || 1,
      aspectRatio: aspectRatio === "Custom" ? customAspectRatio : aspectRatio,
      style: videoStyle === "Custom" ? "Custom" : videoStyle,
    };

    if (videoStyle === "Custom") {
      config.customStyle = {
        prompt: customStylePrompt,
        referenceImage: customStyleImage || undefined
      };
    }

    return config;
  };

  const revokeIfBlob = (url: string | null | undefined) => {
    if (url && url.startsWith("blob:")) {
      URL.revokeObjectURL(url);
    }
  };

  const clearVideoState = useCallback(() => {
    setExtractedAudio((prev) => {
      if (prev?.audioObjectUrl && prev.audioObjectUrl !== sourceAudioUrl) {
        revokeIfBlob(prev.audioObjectUrl);
      }
      return null;
    });
    setVideoPreviewUrl((prev) => {
      revokeIfBlob(prev);
      return null;
    });
  }, [sourceAudioUrl]);

  const handleVideoFile = useCallback(async (file: File) => {
    setInputType('video');
    setError(null);
    setIsExtractingAudio(true);
    setProcessingLabel('Reading video details...');

    setExtractedAudio((prev) => {
      revokeIfBlob(prev?.audioObjectUrl);
      return null;
    });
    setVideoPreviewUrl((prev) => {
      revokeIfBlob(prev);
      return null;
    });

    const previewUrl = URL.createObjectURL(file);
    setVideoPreviewUrl(previewUrl);

    try {
      const result = await extractAudioFromVideo(file, (stage) => {
        setProcessingLabel(stage);
      });
      setExtractedAudio(result);
      setSourceAudioUrl(result.audioObjectUrl);

      // Automatically match target duration to the video's duration
      if (result.durationSeconds > 0) {
        const mins = Math.max(0.1, Number((result.durationSeconds / 60).toFixed(1)));
        setDurationMinutes(String(mins));
      }
    } catch (err: any) {
      console.error(err);
      URL.revokeObjectURL(previewUrl);
      setVideoPreviewUrl(null);
      setError(err?.message || "Failed to extract audio from video. Please try another file.");
    } finally {
      setIsExtractingAudio(false);
      setProcessingLabel('');
    }
  }, []);

  const handleGenerateFromExtractedAudio = async () => {
    if (!extractedAudio) return;
    setIsProcessing(true);
    setProcessingLabel('Transcribing audio & building storyboard...');
    setError(null);
    try {
      const result = await processVoiceOrText(
        extractedAudio.audioId || !extractedAudio.audioBase64
          ? null
          : { data: extractedAudio.audioBase64, mimeType: extractedAudio.mimeType },
        true,
        getVideoConfig(),
        'video',
        extractedAudio.fileName,
        extractedAudio.audioId
      );
      setSourceAudioUrl(extractedAudio.audioObjectUrl);
      setScriptData(result);
    } catch (err: any) {
      console.error(err);
      setError(err?.message || "Failed to generate storyboard from extracted audio.");
    } finally {
      setIsProcessing(false);
      setProcessingLabel('');
    }
  };

  const onDrop = useCallback(async (acceptedFiles: File[]) => {
    if (acceptedFiles.length === 0) return;

    const file = acceptedFiles[0];
    // Seamlessly handle video files dropped onto the Voice tab
    if (isVideoFile(file)) {
      await handleVideoFile(file);
      return;
    }

    setIsProcessing(true);
    setProcessingLabel('Analyzing voice...');
    setError(null);

    try {
      const audioPreviewUrl = URL.createObjectURL(file);
      setSourceAudioUrl((prev) => {
        if (prev && prev !== extractedAudio?.audioObjectUrl) URL.revokeObjectURL(prev);
        return audioPreviewUrl;
      });

      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const base64Data = (reader.result as string).split(',')[1];
          const result = await processVoiceOrText(
            { data: base64Data, mimeType: file.type || 'audio/mp3' },
            true,
            getVideoConfig(),
            'audio',
            file.name
          );
          setScriptData(result);
        } catch (err: any) {
          console.error(err);
          setError(err?.message || "Failed to process audio. Please try again.");
        } finally {
          setIsProcessing(false);
          setProcessingLabel('');
        }
      };
      reader.readAsDataURL(file);
    } catch (err: any) {
      console.error(err);
      setError(err?.message || "Failed to process audio. Please try again.");
      setIsProcessing(false);
      setProcessingLabel('');
    }
  }, [durationMinutes, aspectRatio, customAspectRatio, videoStyle, customStylePrompt, customStyleImage, handleVideoFile, extractedAudio]);

  const onDropVideo = useCallback(async (acceptedFiles: File[]) => {
    if (acceptedFiles.length === 0) return;
    await handleVideoFile(acceptedFiles[0]);
  }, [handleVideoFile]);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      'audio/*': ['.mp3', '.wav', '.m4a', '.ogg', '.aac', '.flac', '.webm'],
      'video/*': ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.ogv'],
    },
    multiple: false
  } as any);

  const {
    getRootProps: getVideoRootProps,
    getInputProps: getVideoInputProps,
    isDragActive: isVideoDragActive
  } = useDropzone({
    onDrop: onDropVideo,
    accept: {
      'video/*': ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.ogv', '.mpeg', '.mpg', '.3gp'],
    },
    multiple: false
  } as any);

  const handleTextSubmit = async () => {
    if (!textInput.trim()) return;
    setIsProcessing(true);
    setError(null);
    try {
      const result = await processVoiceOrText(textInput, false, getVideoConfig());
      setScriptData(result);
    } catch (err: any) {
      console.error(err);
      setError(err?.message || "Failed to process text. Please check your API settings.");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleGenerateSceneImage = async (sceneIndex: number) => {
    if (!scriptData) return;
    
    setScriptData(prev => {
      if (!prev) return prev;
      const newScenes = [...prev.scenes];
      newScenes[sceneIndex] = { 
        ...newScenes[sceneIndex], 
        is_generating: true,
        error: undefined 
      };
      return { ...prev, scenes: newScenes };
    });

    try {
      const imageUrl = await generateImage(
        scriptData.scenes[sceneIndex].image_prompt, 
        scriptData.config?.aspectRatio || "16:9"
      );
      setScriptData(prev => {
        if (!prev) return prev;
        const newScenes = [...prev.scenes];
        newScenes[sceneIndex] = { 
          ...newScenes[sceneIndex], 
          generated_image: imageUrl, 
          is_generating: false 
        };
        return { ...prev, scenes: newScenes };
      });
    } catch (err: any) {
      console.error(err);
      setScriptData(prev => {
        if (!prev) return prev;
        const newScenes = [...prev.scenes];
        newScenes[sceneIndex] = { 
          ...newScenes[sceneIndex], 
          is_generating: false,
          error: err?.message || "Failed to generate image. Please check your API key in Settings > Secrets."
        };
        return { ...prev, scenes: newScenes };
      });
    }
  };

  const handleGenerateSceneVideo = async (sceneIndex: number) => {
    if (!scriptData) return;
    const scene = scriptData.scenes[sceneIndex];
    if (!scene.generated_image) return;

    // Check for API Key if host environment provides aistudio interface
    if (typeof window !== "undefined" && window.aistudio?.hasSelectedApiKey) {
      try {
        const hasKey = await window.aistudio.hasSelectedApiKey();
        if (!hasKey) {
          const confirm = window.confirm("Video generation with Veo requires a billing-enabled Gemini API key. Would you like to select one now?");
          if (confirm && window.aistudio.openSelectKey) {
            await window.aistudio.openSelectKey();
          }
        }
      } catch (e) {
        console.warn("Could not check AI Studio key status:", e);
      }
    }

    setScriptData(prev => {
      if (!prev) return prev;
      const newScenes = [...prev.scenes];
      newScenes[sceneIndex] = { 
        ...newScenes[sceneIndex], 
        is_generating_video: true,
        error: undefined 
      };
      return { ...prev, scenes: newScenes };
    });

    try {
      const videoUrl = await generateVideoFromImage(
        scene.generated_image,
        scene.visual_description,
        scriptData.config?.aspectRatio || "16:9"
      );
      setScriptData(prev => {
        if (!prev) return prev;
        const newScenes = [...prev.scenes];
        newScenes[sceneIndex] = { 
          ...newScenes[sceneIndex], 
          generated_video: videoUrl, 
          is_generating_video: false 
        };
        return { ...prev, scenes: newScenes };
      });
    } catch (err: any) {
      console.error(err);
      let errorMessage = err?.message || "Failed to generate video.";
      
      if (err?.message?.includes("Requested entity was not found") && window.aistudio?.openSelectKey) {
        errorMessage = "API Key session expired. Please re-select your key in Settings.";
        await window.aistudio.openSelectKey();
      }
      
      setScriptData(prev => {
        if (!prev) return prev;
        const newScenes = [...prev.scenes];
        newScenes[sceneIndex] = { 
          ...newScenes[sceneIndex], 
          is_generating_video: false,
          error: errorMessage
        };
        return { ...prev, scenes: newScenes };
      });
    }
  };

  const handleDownloadAllImages = async () => {
    if (!scriptData) return;
    
    const imagesToDownload = scriptData.scenes.filter(s => s.generated_image);
    if (imagesToDownload.length === 0) {
      setError("No images generated yet.");
      return;
    }

    setIsZipping(true);
    try {
      const zip = new JSZip();
      const folder = zip.folder("voxgen-images");
      
      imagesToDownload.forEach((scene) => {
        if (scene.generated_image) {
          const base64Data = scene.generated_image.split(',')[1];
          // Include duration in the filename
          folder?.file(`scene-${scene.scene_number}-${scene.duration_seconds}s.png`, base64Data, { base64: true });
        }
      });

      const content = await zip.generateAsync({ type: "blob" });
      const url = window.URL.createObjectURL(content);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${scriptData.title.toLowerCase().replace(/\s+/g, '-')}-images.zip`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error(err);
      setError("Failed to create zip file.");
    } finally {
      setIsZipping(false);
    }
  };

  const handleDownloadScriptText = () => {
    if (!scriptData) return;

    const totalSecs = scriptData.scenes.reduce((acc, s) => acc + (Number(s.duration_seconds) || 0), 0);
    const mins = (totalSecs / 60).toFixed(1);

    let content = `VOXGEN AI STORYBOARD SCRIPT: ${scriptData.title}\n`;
    content += `Target Duration: ${totalSecs} seconds (${mins} minutes)\n`;
    content += `Total Scenes: ${scriptData.scenes.length}\n`;
    content += `Visual Style: ${scriptData.config?.style || "Cinematic"}\n`;
    content += `==================================================\n\n`;

    scriptData.scenes.forEach((scene) => {
      content += `SCENE ${scene.scene_number} [Duration: ${scene.duration_seconds}s]\n`;
      content += `NARRATION:\n${scene.narration}\n\n`;
      content += `VISUAL DESCRIPTION:\n${scene.visual_description}\n\n`;
      content += `IMAGE PROMPT:\n${scene.image_prompt}\n`;
      content += `--------------------------------------------------\n\n`;
    });

    const blob = new Blob([content], { type: 'text/plain' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${scriptData.title.toLowerCase().replace(/\s+/g, '-')}-script.txt`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(url);
  };

  const handleDownloadJSON = () => {
    if (!scriptData) return;
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(scriptData, null, 2));
    const downloadAnchorNode = document.createElement('a');
    downloadAnchorNode.setAttribute("href", dataStr);
    downloadAnchorNode.setAttribute("download", `${scriptData.title.toLowerCase().replace(/\s+/g, '-')}-script.json`);
    document.body.appendChild(downloadAnchorNode);
    downloadAnchorNode.click();
    downloadAnchorNode.remove();
  };

  const handleStyleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      setCustomStyleImage(reader.result as string);
    };
    reader.readAsDataURL(file);
  };

  const handleGenerateAllVideos = async () => {
    if (!scriptData) return;
    
    const scenesToAnimate = scriptData.scenes.filter(s => s.generated_image && !s.generated_video && !s.is_generating_video);
    if (scenesToAnimate.length === 0) {
      setError("No images ready to animate. Generate visuals first.");
      return;
    }

    // Check for API Key once if host environment provides aistudio
    if (typeof window !== "undefined" && window.aistudio?.hasSelectedApiKey) {
      try {
        const hasKey = await window.aistudio.hasSelectedApiKey();
        if (!hasKey) {
          const confirm = window.confirm("Bulk video generation requires a paid Gemini API key. Would you like to select one now?");
          if (confirm && window.aistudio.openSelectKey) {
            await window.aistudio.openSelectKey();
          } else {
            return;
          }
        }
      } catch (e) {
        console.warn("Could not check AI Studio key status:", e);
      }
    }

    for (const scene of scenesToAnimate) {
      const index = scriptData.scenes.findIndex(s => s.scene_number === scene.scene_number);
      if (index !== -1) {
        await handleGenerateSceneVideo(index);
      }
    }
  };

  const handleGenerateAllVisuals = async () => {
    if (!scriptData) return;
    
    const scenesToGenerate = scriptData.scenes.filter(s => !s.generated_image && !s.is_generating);
    if (scenesToGenerate.length === 0) {
      setError("All visuals are already generated.");
      return;
    }

    for (const scene of scenesToGenerate) {
      const index = scriptData.scenes.findIndex(s => s.scene_number === scene.scene_number);
      if (index !== -1) {
        await handleGenerateSceneImage(index);
      }
    }
  };

  const handleRegenerateSceneDetails = async (sceneIndex: number) => {
    if (!scriptData) return;
    
    setScriptData(prev => {
      if (!prev) return prev;
      const newScenes = [...prev.scenes];
      newScenes[sceneIndex] = { 
        ...newScenes[sceneIndex], 
        is_regenerating_details: true,
        error: undefined 
      };
      return { ...prev, scenes: newScenes };
    });

    try {
      const details = await regenerateSceneDetails(
        scriptData.scenes[sceneIndex],
        scriptData.config!
      );
      
      setScriptData(prev => {
        if (!prev) return prev;
        const newScenes = [...prev.scenes];
        newScenes[sceneIndex] = { 
          ...newScenes[sceneIndex], 
          visual_description: details.visual_description,
          image_prompt: details.image_prompt,
          is_regenerating_details: false,
          // Clear generated assets if they exist, as the prompt has changed
          generated_image: undefined,
          generated_video: undefined
        };
        return { ...prev, scenes: newScenes };
      });
    } catch (err: any) {
      console.error(err);
      setScriptData(prev => {
        if (!prev) return prev;
        const newScenes = [...prev.scenes];
        newScenes[sceneIndex] = { 
          ...newScenes[sceneIndex], 
          is_regenerating_details: false,
          error: err?.message || "Failed to regenerate scene details."
        };
        return { ...prev, scenes: newScenes };
      });
    }
  };

  const handleDownloadSourceAudio = () => {
    if (!sourceAudioUrl) return;
    const origName = scriptData?.sourceFileName || scriptData?.title || "voxgen-audio";
    const extMatch = scriptData?.sourceType === "audio" ? origName.match(/(\.[^/.]+)$/) : null;
    const ext = extMatch
      ? extMatch[1].toLowerCase()
      : `.${extractedAudio?.fileExtension || "mp3"}`;
    const baseName = origName
      .replace(/\.[^/.]+$/, "")
      .toLowerCase()
      .replace(/\s+/g, "-");
    const link = document.createElement("a");
    link.href = sourceAudioUrl;
    link.download = `${baseName}${scriptData?.sourceType === "video" ? "-audio" : ""}${ext}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const reset = () => {
    revokeIfBlob(extractedAudio?.audioObjectUrl);
    if (sourceAudioUrl && sourceAudioUrl !== extractedAudio?.audioObjectUrl) {
      revokeIfBlob(sourceAudioUrl);
    }
    revokeIfBlob(videoPreviewUrl);
    setExtractedAudio(null);
    setVideoPreviewUrl(null);
    setSourceAudioUrl(null);
    setIsPreviewOpen(false);
    setScriptData(null);
    setTextInput('');
    setError(null);
    setProcessingLabel('');
  };

  const generatedImagesCount = scriptData?.scenes.filter(s => s.generated_image).length || 0;
  const generatedVideosCount = scriptData?.scenes.filter(s => s.generated_video).length || 0;
  const isAnyVisualGenerating = scriptData?.scenes.some(s => s.is_generating) || false;
  const isAnyVideoGenerating = scriptData?.scenes.some(s => s.is_generating_video) || false;

  return (
    <div className="min-h-screen flex flex-col">
      {/* Header */}
      <header className="p-6 flex justify-between items-center border-b border-white/10 glass sticky top-0 z-50">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-500 flex items-center justify-center shadow-lg shadow-emerald-500/20">
            <Sparkles className="text-white w-6 h-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight">VoxGen AI</h1>
            <p className="text-xs text-zinc-400 font-mono uppercase tracking-widest">Content Architect</p>
          </div>
        </div>
        
        {scriptData && (
          <button 
            onClick={reset}
            className="flex items-center gap-2 px-4 py-2 rounded-full glass glass-hover text-sm font-medium"
          >
            <RefreshCw className="w-4 h-4" />
            Start Over
          </button>
        )}
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto p-6 md:p-12">
        <AnimatePresence mode="wait">
          {!scriptData ? (
            <motion.div 
              key="input-stage"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              className="space-y-12"
            >
              <div className="text-center space-y-4">
                <h2 className="text-5xl md:text-7xl font-serif italic font-light leading-tight">
                  Media to Visuals. <br />
                  <span className="text-emerald-400">Instantly.</span>
                </h2>
                <p className="text-zinc-400 max-w-xl mx-auto text-lg">
                  Upload a video, drop your voice, or paste a script. We extract the audio automatically and transform it into a structured cinematic storyboard with professional prompts.
                </p>
              </div>

              <div className="max-w-3xl mx-auto space-y-10">
                {/* Configuration Panel */}
                <div className="space-y-6 p-8 rounded-3xl glass border border-white/10">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
                    {/* Duration */}
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <label className="flex items-center gap-2 text-[10px] uppercase tracking-widest text-zinc-500 font-bold">
                          <Clock className="w-3 h-3" />
                          Target Duration
                        </label>
                        <span className="text-[11px] font-mono text-emerald-400 font-medium">
                          {totalSecondsEst}s ({estimatedScenes} scenes)
                        </span>
                      </div>
                      <div className="relative">
                        <input 
                          type="number" 
                          min="0.1" 
                          step="0.1"
                          max="30"
                          value={durationMinutes}
                          onChange={(e) => setDurationMinutes(e.target.value)}
                          className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-2 pr-12 text-sm font-mono text-emerald-400 focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
                          placeholder="e.g. 2"
                        />
                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-mono text-zinc-500 pointer-events-none">
                          min
                        </span>
                      </div>
                      {/* Quick Presets */}
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {[
                          { label: "30s", val: "0.5" },
                          { label: "1m", val: "1" },
                          { label: "2m", val: "2" },
                          { label: "3m", val: "3" },
                          { label: "5m", val: "5" },
                        ].map((preset) => (
                          <button
                            key={preset.val}
                            type="button"
                            onClick={() => setDurationMinutes(preset.val)}
                            className={cn(
                              "px-2 py-1 rounded-lg text-xs font-mono transition-all",
                              durationMinutes === preset.val
                                ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                                : "bg-white/5 text-zinc-400 hover:bg-white/10 hover:text-zinc-200 border border-white/5"
                            )}
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Aspect Ratio */}
                    <div className="space-y-3">
                      <label className="flex items-center gap-2 text-[10px] uppercase tracking-widest text-zinc-500 font-bold">
                        <Maximize className="w-3 h-3" />
                        Aspect Ratio
                      </label>
                      <div className="space-y-2">
                        <select 
                          value={aspectRatio}
                          onChange={(e) => setAspectRatio(e.target.value as AspectRatio)}
                          className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
                        >
                          {ASPECT_RATIOS.map(ratio => (
                            <option key={ratio} value={ratio} className="bg-zinc-900">{ratio}</option>
                          ))}
                        </select>
                        {aspectRatio === "Custom" && (
                          <input 
                            type="text"
                            value={customAspectRatio}
                            onChange={(e) => setCustomAspectRatio(e.target.value)}
                            placeholder="e.g. 21:9"
                            className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-2 text-xs font-mono text-zinc-300 focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
                          />
                        )}
                      </div>
                    </div>

                    {/* Style */}
                    <div className="space-y-3">
                      <label className="flex items-center gap-2 text-[10px] uppercase tracking-widest text-zinc-500 font-bold">
                        <Layers className="w-3 h-3" />
                        Visual Style
                      </label>
                      <select 
                        value={videoStyle}
                        onChange={(e) => setVideoStyle(e.target.value as VideoStyle)}
                        className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
                      >
                        {VIDEO_STYLES.map(style => (
                          <option key={style} value={style} className="bg-zinc-900">{style}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Custom Style Details */}
                  <AnimatePresence>
                    {videoStyle === "Custom" && (
                      <motion.div 
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: 'auto' }}
                        exit={{ opacity: 0, height: 0 }}
                        className="space-y-4 pt-4 border-t border-white/5 overflow-hidden"
                      >
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                          <div className="space-y-2">
                            <label className="text-[10px] uppercase tracking-widest text-zinc-500 font-bold">Style Prompt</label>
                            <textarea 
                              value={customStylePrompt}
                              onChange={(e) => setCustomStylePrompt(e.target.value)}
                              placeholder="Describe your custom style (e.g. 'Hand-drawn charcoal sketch with heavy textures and high contrast')..."
                              className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm text-zinc-300 focus:outline-none focus:ring-1 focus:ring-emerald-500/50 h-24 resize-none"
                            />
                          </div>
                          <div className="space-y-2">
                            <label className="text-[10px] uppercase tracking-widest text-zinc-500 font-bold">Reference Image (Optional)</label>
                            <div 
                              onClick={() => styleImageInputRef.current?.click()}
                              className="w-full h-24 bg-white/5 border border-dashed border-white/10 rounded-xl flex flex-col items-center justify-center cursor-pointer hover:bg-white/10 transition-all relative overflow-hidden"
                            >
                              {customStyleImage ? (
                                <>
                                  <img src={customStyleImage} className="w-full h-full object-cover opacity-50" alt="Style reference" />
                                  <div className="absolute inset-0 flex items-center justify-center">
                                    <button 
                                      onClick={(e) => { e.stopPropagation(); setCustomStyleImage(null); }}
                                      className="p-1 bg-black/50 rounded-full hover:bg-red-500 transition-colors"
                                    >
                                      <X className="w-4 h-4" />
                                    </button>
                                  </div>
                                </>
                              ) : (
                                <>
                                  <Plus className="w-6 h-6 text-zinc-600 mb-1" />
                                  <span className="text-[10px] text-zinc-500">Upload Image</span>
                                </>
                              )}
                              <input 
                                type="file" 
                                ref={styleImageInputRef}
                                onChange={handleStyleImageUpload}
                                accept="image/*"
                                className="hidden"
                              />
                            </div>
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                {/* Input Type Toggle */}
                <div className="flex flex-wrap justify-center p-1 rounded-2xl bg-white/5 border border-white/10 w-fit mx-auto gap-1">
                  <button
                    onClick={() => setInputType('audio')}
                    className={cn(
                      "flex items-center gap-2 px-5 py-3 rounded-xl transition-all font-medium text-sm",
                      inputType === 'audio' ? "bg-emerald-500 text-white shadow-lg" : "text-zinc-400 hover:text-white"
                    )}
                  >
                    <Mic className="w-4 h-4" />
                    Voice Input
                  </button>
                  <button
                    onClick={() => setInputType('video')}
                    className={cn(
                      "flex items-center gap-2 px-5 py-3 rounded-xl transition-all font-medium text-sm",
                      inputType === 'video' ? "bg-emerald-500 text-white shadow-lg" : "text-zinc-400 hover:text-white"
                    )}
                  >
                    <Video className="w-4 h-4" />
                    Video Input
                  </button>
                  <button
                    onClick={() => setInputType('text')}
                    className={cn(
                      "flex items-center gap-2 px-5 py-3 rounded-xl transition-all font-medium text-sm",
                      inputType === 'text' ? "bg-emerald-500 text-white shadow-lg" : "text-zinc-400 hover:text-white"
                    )}
                  >
                    <FileText className="w-4 h-4" />
                    Text Script
                  </button>
                </div>

                {/* Input Area */}
                <div className="relative">
                  {inputType === 'audio' ? (
                    <div 
                      {...getRootProps()} 
                      className={cn(
                        "border-2 border-dashed rounded-3xl p-12 text-center transition-all cursor-pointer group",
                        isDragActive ? "border-emerald-500 bg-emerald-500/5" : "border-white/10 hover:border-white/20 hover:bg-white/5"
                      )}
                    >
                      <input {...getInputProps()} />
                      <div className="w-20 h-20 rounded-full bg-white/5 flex items-center justify-center mx-auto mb-6 group-hover:scale-110 transition-transform">
                        <Upload className="w-8 h-8 text-zinc-400 group-hover:text-emerald-400" />
                      </div>
                      <h3 className="text-xl font-medium mb-2">Drop your audio or video here</h3>
                      <p className="text-zinc-500 text-sm">MP3, WAV, M4A, OGG — or drop a video to auto-extract its audio</p>
                    </div>
                  ) : inputType === 'video' ? (
                    extractedAudio ? (
                      <VideoExtractorCard
                        videoPreviewUrl={videoPreviewUrl}
                        extractedAudio={extractedAudio}
                        isProcessing={isProcessing}
                        processingLabel={processingLabel}
                        onGenerateStoryboard={handleGenerateFromExtractedAudio}
                        onReset={clearVideoState}
                        onApplyVideoDuration={setDurationMinutes}
                        currentDurationMinutes={durationMinutes}
                      />
                    ) : (
                      <div
                        {...getVideoRootProps()}
                        className={cn(
                          "border-2 border-dashed rounded-3xl p-12 text-center transition-all cursor-pointer group",
                          isVideoDragActive ? "border-emerald-500 bg-emerald-500/5" : "border-white/10 hover:border-white/20 hover:bg-white/5"
                        )}
                      >
                        <input {...getVideoInputProps()} />
                        <div className="w-20 h-20 rounded-full bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center mx-auto mb-6 group-hover:scale-110 transition-transform">
                          <Video className="w-8 h-8 text-emerald-400" />
                        </div>
                        <h3 className="text-xl font-medium mb-2">Drop your video here</h3>
                        <p className="text-zinc-500 text-sm max-w-md mx-auto">
                          MP4, MOV, WebM, MKV, or AVI (up to 10 GB). Audio is extracted automatically and converted into your full storyboard.
                        </p>
                      </div>
                    )
                  ) : (
                    <div className="space-y-4">
                      <textarea
                        value={textInput}
                        onChange={(e) => setTextInput(e.target.value)}
                        placeholder="Paste your script or ideas here..."
                        className="w-full h-48 bg-white/5 border border-white/10 rounded-3xl p-6 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition-all resize-none text-lg"
                      />
                      <button
                        onClick={handleTextSubmit}
                        disabled={!textInput.trim() || isProcessing}
                        className="w-full py-4 bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-2xl font-bold text-lg shadow-xl shadow-emerald-500/20 transition-all flex items-center justify-center gap-2"
                      >
                        {isProcessing ? <Loader2 className="w-6 h-6 animate-spin" /> : <Sparkles className="w-6 h-6" />}
                        Generate Storyboard
                      </button>
                    </div>
                  )}

                  {((isProcessing && inputType === 'audio') || isExtractingAudio) && (
                    <div className="absolute inset-0 bg-black/75 backdrop-blur-sm rounded-3xl flex flex-col items-center justify-center space-y-4 px-6 text-center">
                      <Loader2 className="w-12 h-12 text-emerald-500 animate-spin" />
                      <p className="text-lg font-medium text-white">
                        {processingLabel || (isExtractingAudio ? "Extracting audio from video..." : "Analyzing voice...")}
                      </p>
                      {isExtractingAudio && (
                        <p className="text-xs text-zinc-400 font-mono">
                          Extracting compact mono audio for fast transcription
                        </p>
                      )}
                    </div>
                  )}
                </div>

                {error && (
                  <p className="text-red-400 text-center text-sm bg-red-400/10 py-3 rounded-xl border border-red-400/20">
                    {error}
                  </p>
                )}
              </div>
            </motion.div>
          ) : (
            <motion.div 
              key="output-stage"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="space-y-12"
            >
              {/* Script Header */}
              <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 border-b border-white/10 pb-12">
                <div className="space-y-4">
                  <div className="flex items-center gap-2 text-emerald-400 font-mono text-xs uppercase tracking-widest">
                    <CheckCircle2 className="w-4 h-4" />
                    Storyboard Generated
                  </div>
                  <h2 className="text-4xl md:text-6xl font-serif font-bold italic">{scriptData.title}</h2>
                  <div className="flex items-center gap-4 text-zinc-400">
                    {(() => {
                      const actualSecs = scriptData.scenes.reduce((acc, s) => acc + (Number(s.duration_seconds) || 0), 0);
                      const isMinutes = actualSecs >= 60;
                      return (
                        <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/5 border border-white/10 text-sm font-medium">
                          <Clock className="w-4 h-4 text-emerald-400" />
                          <span>{isMinutes ? `${(actualSecs / 60).toFixed(1)} min (${actualSecs}s)` : `${actualSecs}s Total`}</span>
                        </div>
                      );
                    })()}
                    <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/5 border border-white/10 text-sm">
                      <ImageIcon className="w-4 h-4 text-zinc-400" />
                      {scriptData.scenes.length} Scenes
                    </div>
                    <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-sm">
                      <Layers className="w-4 h-4" />
                      {scriptData.config?.style}
                    </div>
                    {scriptData.sourceType === 'video' && (
                      <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-500/10 border border-blue-500/20 text-blue-300 text-sm">
                        <AudioLines className="w-4 h-4" />
                        <span className="max-w-[180px] truncate" title={scriptData.sourceFileName}>
                          Audio from {scriptData.sourceFileName || 'video'}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
                
                <div className="flex flex-wrap gap-3">
                  {sourceAudioUrl && (
                    <button
                      onClick={handleDownloadSourceAudio}
                      className="flex items-center gap-2 px-6 py-3 rounded-2xl glass glass-hover text-sm font-medium"
                    >
                      <AudioLines className="w-4 h-4 text-emerald-400" />
                      {scriptData.sourceType === "video" ? "Download Extracted Audio" : "Download Audio"}
                    </button>
                  )}
                  <button 
                    onClick={handleDownloadScriptText}
                    className="flex items-center gap-2 px-6 py-3 rounded-2xl glass glass-hover text-sm font-medium"
                  >
                    <FileText className="w-4 h-4" />
                    Download Script (TXT)
                  </button>
                  <button 
                    onClick={handleDownloadJSON}
                    className="flex items-center gap-2 px-6 py-3 rounded-2xl glass glass-hover text-sm font-medium"
                  >
                    <Download className="w-4 h-4" />
                    Export JSON
                  </button>
                  <button 
                    onClick={handleGenerateAllVisuals}
                    disabled={isAnyVisualGenerating || (scriptData && generatedImagesCount === scriptData.scenes.length)}
                    className={cn(
                      "flex items-center gap-2 px-6 py-3 rounded-2xl text-sm font-medium transition-all",
                      !isAnyVisualGenerating && scriptData && generatedImagesCount < scriptData.scenes.length
                        ? "bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/20" 
                        : "bg-white/5 text-zinc-500 border border-white/5 cursor-not-allowed"
                    )}
                  >
                    {isAnyVisualGenerating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                    Generate All Visuals ({generatedImagesCount}/{scriptData?.scenes.length})
                  </button>
                  <button 
                    onClick={handleGenerateAllVideos}
                    disabled={generatedImagesCount === 0 || isAnyVideoGenerating}
                    className={cn(
                      "flex items-center gap-2 px-6 py-3 rounded-2xl text-sm font-medium transition-all",
                      generatedImagesCount > 0 && !isAnyVideoGenerating
                        ? "bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 border border-blue-500/20" 
                        : "bg-white/5 text-zinc-500 border border-white/5 cursor-not-allowed"
                    )}
                  >
                    {isAnyVideoGenerating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                    Animate All Scenes ({generatedVideosCount}/{scriptData.scenes.length})
                  </button>
                  <button 
                    onClick={handleDownloadAllImages}
                    disabled={generatedImagesCount === 0 || isZipping}
                    className={cn(
                      "flex items-center gap-2 px-6 py-3 rounded-2xl text-sm font-medium transition-all",
                      generatedImagesCount > 0 
                        ? "bg-white/10 hover:bg-white/20 text-white border border-white/20" 
                        : "bg-white/5 text-zinc-500 border border-white/5 cursor-not-allowed"
                    )}
                  >
                    {isZipping ? <Loader2 className="w-4 h-4 animate-spin" /> : <Images className="w-4 h-4" />}
                    Download All Images ({generatedImagesCount})
                  </button>
                  <button 
                    onClick={() => setIsPreviewOpen(true)}
                    className="flex items-center gap-2 px-6 py-3 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-white text-sm font-bold shadow-lg shadow-emerald-500/20 transition-all"
                  >
                    <Play className="w-4 h-4" />
                    Preview Video
                  </button>
                </div>
              </div>

              {/* Scenes Grid */}
              <div className="grid grid-cols-1 gap-12">
                {scriptData.scenes.map((scene, idx) => (
                  <motion.div 
                    key={scene.scene_number}
                    initial={{ opacity: 0, x: -20 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: idx * 0.1 }}
                    className="group grid grid-cols-1 lg:grid-cols-12 gap-8 items-start"
                  >
                    {/* Scene Info */}
                    <div className="lg:col-span-5 space-y-6">
                      <div className="flex items-center gap-4">
                        <span className="text-5xl font-serif italic text-zinc-800 group-hover:text-emerald-500/20 transition-colors">
                          {String(scene.scene_number).padStart(2, '0')}
                        </span>
                        <div className="h-px flex-1 bg-white/10" />
                        <span className="font-mono text-xs text-zinc-500 uppercase tracking-tighter">
                          {scene.duration_seconds}s
                        </span>
                      </div>

                      <div className="space-y-4">
                        <div>
                          <label className="text-[10px] uppercase tracking-widest text-zinc-500 font-bold mb-1 block">Narration</label>
                          <p className="text-lg leading-relaxed text-zinc-200">{scene.narration}</p>
                        </div>
                        
                        <div className="space-y-4">
                          <div>
                            <div className="flex items-center justify-between mb-1">
                              <label className="text-[10px] uppercase tracking-widest text-zinc-500 font-bold block">Visual Description</label>
                              <button 
                                onClick={() => handleRegenerateSceneDetails(idx)}
                                disabled={scene.is_regenerating_details}
                                className="p-1 hover:bg-white/5 rounded-lg transition-colors text-zinc-500 hover:text-emerald-400"
                                title="Regenerate Scene Details"
                              >
                                {scene.is_regenerating_details ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <RefreshCw className="w-3 h-3" />
                                )}
                              </button>
                            </div>
                            <p className="text-sm text-zinc-400 italic">"{scene.visual_description}"</p>
                          </div>

                          <div>
                            <div className="flex items-center justify-between mb-1">
                              <label className="text-[10px] uppercase tracking-widest text-zinc-500 font-bold block">Image Prompt</label>
                              <button 
                                onClick={() => {
                                  navigator.clipboard.writeText(scene.image_prompt);
                                  setCopiedSceneIndex(idx);
                                  setTimeout(() => setCopiedSceneIndex(null), 2000);
                                }}
                                className="flex items-center gap-1 px-1.5 py-0.5 hover:bg-white/5 rounded-lg transition-colors text-zinc-500 hover:text-emerald-400 text-[11px]"
                                title="Copy Prompt"
                              >
                                {copiedSceneIndex === idx ? (
                                  <>
                                    <Check className="w-3 h-3 text-emerald-400" />
                                    <span className="text-emerald-400 font-mono text-[10px]">Copied</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3 h-3" />
                                    <span className="font-mono text-[10px]">Copy</span>
                                  </>
                                )}
                              </button>
                            </div>
                            <p className="text-xs text-zinc-500 line-clamp-2 hover:line-clamp-none transition-all cursor-help">
                              {scene.image_prompt}
                            </p>
                          </div>
                        </div>

                        <div className="pt-4 space-y-3">
                          {scene.error && (
                            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs flex items-center gap-2">
                              <X className="w-3 h-3 flex-shrink-0" />
                              {scene.error}
                            </div>
                          )}
                          
                          <button 
                            onClick={() => handleGenerateSceneImage(idx)}
                            disabled={scene.is_generating}
                            className={cn(
                              "w-full flex items-center justify-between p-4 rounded-2xl transition-all",
                              scene.generated_image 
                                ? "bg-emerald-500/10 border border-emerald-500/20 text-emerald-400" 
                                : "bg-white/5 border border-white/10 hover:border-emerald-500/50 text-zinc-300",
                              scene.error && !scene.generated_image && "border-red-500/30"
                            )}
                          >
                            <div className="flex items-center gap-3">
                              {scene.is_generating ? (
                                <Loader2 className="w-5 h-5 animate-spin" />
                              ) : scene.generated_image ? (
                                <CheckCircle2 className="w-5 h-5" />
                              ) : (
                                <ImageIcon className="w-5 h-5" />
                              )}
                              <span className="text-sm font-medium">
                                {scene.is_generating ? "Generating Visual..." : scene.generated_image ? "Visual Generated" : "Generate Visual"}
                              </span>
                            </div>
                            <ChevronRight className="w-4 h-4 opacity-50" />
                          </button>

                          {scene.generated_image && (
                            <button 
                              onClick={() => handleGenerateSceneVideo(idx)}
                              disabled={scene.is_generating_video}
                              className={cn(
                                "w-full flex items-center justify-between p-4 rounded-2xl transition-all",
                                scene.generated_video 
                                  ? "bg-blue-500/10 border border-blue-500/20 text-blue-400" 
                                  : "bg-white/5 border border-white/10 hover:border-blue-500/50 text-zinc-300"
                              )}
                            >
                              <div className="flex items-center gap-3">
                                {scene.is_generating_video ? (
                                  <Loader2 className="w-5 h-5 animate-spin" />
                                ) : scene.generated_video ? (
                                  <CheckCircle2 className="w-5 h-5" />
                                ) : (
                                  <Play className="w-5 h-5" />
                                )}
                                <span className="text-sm font-medium">
                                  {scene.is_generating_video ? "Generating Video..." : scene.generated_video ? "Video Generated" : "Convert to Video (Veo 3.1)"}
                                </span>
                              </div>
                              <ChevronRight className="w-4 h-4 opacity-50" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Scene Visual */}
                    <div 
                      className={cn(
                        "lg:col-span-7 rounded-3xl overflow-hidden bg-white/5 border border-white/10 relative group/visual",
                        scriptData.config?.aspectRatio === "16:9" && "aspect-video",
                        scriptData.config?.aspectRatio === "9:16" && "aspect-[9/16] max-w-sm mx-auto",
                        scriptData.config?.aspectRatio === "1:1" && "aspect-square max-w-lg mx-auto",
                        scriptData.config?.aspectRatio === "4:3" && "aspect-[4/3]",
                        !["16:9", "9:16", "1:1", "4:3"].includes(scriptData.config?.aspectRatio || "") && "aspect-video" // Default for custom
                      )}
                    >
                      {scene.generated_video ? (
                        <video 
                          src={scene.generated_video} 
                          controls 
                          className="w-full h-full object-cover"
                          autoPlay
                          loop
                          muted
                        />
                      ) : scene.generated_image ? (
                        <img 
                          src={scene.generated_image} 
                          alt={`Scene ${scene.scene_number}`}
                          className="w-full h-full object-cover transition-transform duration-700 group-hover/visual:scale-105"
                        />
                      ) : (
                        <div className="absolute inset-0 flex flex-col items-center justify-center p-12 text-center space-y-4">
                          <div className="w-16 h-16 rounded-full bg-white/5 flex items-center justify-center">
                            <ImageIcon className="w-8 h-8 text-zinc-600" />
                          </div>
                          <p className="text-xs text-zinc-500 font-mono uppercase tracking-widest max-w-xs">
                            Visual Prompt Ready: <br />
                            <span className="text-zinc-600 italic normal-case tracking-normal">
                              {scene.image_prompt.substring(0, 100)}...
                            </span>
                          </p>
                        </div>
                      )}
                      
                      {scene.is_generating && (
                        <div className="absolute inset-0 bg-black/80 backdrop-blur-sm flex flex-col items-center justify-center space-y-4">
                          <div className="relative">
                            <div className="w-16 h-16 rounded-full border-2 border-emerald-500/20 border-t-emerald-500 animate-spin" />
                            <Sparkles className="absolute inset-0 m-auto w-6 h-6 text-emerald-500 animate-pulse" />
                          </div>
                          <p className="text-sm font-medium text-emerald-400">Crafting Cinematic Visual...</p>
                        </div>
                      )}

                      {scene.is_generating_video && (
                        <div className="absolute inset-0 bg-black/80 backdrop-blur-sm flex flex-col items-center justify-center space-y-4">
                          <div className="relative">
                            <div className="w-16 h-16 rounded-full border-2 border-blue-500/20 border-t-blue-500 animate-spin" />
                            <Play className="absolute inset-0 m-auto w-6 h-6 text-blue-500 animate-pulse" />
                          </div>
                          <p className="text-sm font-medium text-blue-400">Animating Scene with Veo 3.1...</p>
                          <p className="text-[10px] text-zinc-500 animate-pulse">This may take a minute</p>
                        </div>
                      )}
                    </div>
                  </motion.div>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* Footer */}
      <footer className="p-12 border-t border-white/5 text-center space-y-6">
        <div className="flex justify-center gap-8 text-xs font-mono text-zinc-600 uppercase tracking-widest">
          <span className="flex items-center gap-2"><div className="w-1 h-1 rounded-full bg-emerald-500" /> Video Audio Extraction Ready</span>
          <span className="flex items-center gap-2"><div className="w-1 h-1 rounded-full bg-emerald-500" /> Music Sync Ready</span>
          <span className="flex items-center gap-2"><div className="w-1 h-1 rounded-full bg-emerald-500" /> Subtitle Engine Ready</span>
        </div>
        <p className="text-zinc-500 text-sm">© 2026 VoxGen AI Content Architect.</p>
      </footer>

      {isPreviewOpen && scriptData && (
        <StoryboardPreviewModal
          scriptData={scriptData}
          audioUrl={sourceAudioUrl}
          onClose={() => setIsPreviewOpen(false)}
        />
      )}
    </div>
  );
}
