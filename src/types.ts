export type AspectRatio = "16:9" | "9:16" | "1:1" | "4:3" | "Custom";
export type VideoStyle = "Cinematic" | "Realistic" | "3D Render" | "Anime" | "Cyberpunk" | "Minimalist" | "Custom";

export interface CustomStyleConfig {
  prompt: string;
  referenceImage?: string; // base64
}

export interface VideoConfig {
  durationMinutes: number;
  aspectRatio: string; // Changed to string to support custom ratios like "21:9"
  style: string; // Changed to string to support custom style names
  customStyle?: CustomStyleConfig;
}

export interface Scene {
  scene_number: number;
  duration_seconds: number;
  narration: string;
  visual_description: string;
  image_prompt: string;
  generated_image?: string;
  generated_video?: string;
  is_generating?: boolean;
  is_generating_video?: boolean;
  is_regenerating_details?: boolean;
  error?: string;
}

export interface ScriptData {
  title: string;
  total_duration: string;
  scenes: Scene[];
  config?: VideoConfig;
  sourceType?: "audio" | "video" | "text";
  sourceFileName?: string;
}
