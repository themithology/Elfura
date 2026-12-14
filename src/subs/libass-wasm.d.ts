declare module '@jellyfin/libass-wasm' {
  export interface SubtitleOctopusOptions {
    canvas: HTMLCanvasElement;
    workerUrl: string;
    subContent: string;
    fonts?: string[];
    availableFonts?: Record<string, string>;
    fallbackFont?: string;
    renderMode?: 'wasm-blend' | 'js-blend' | 'lossy';
    targetFps?: number;
    maxRenderHeight?: number;
    libassMemoryLimit?: number;
    libassGlyphLimit?: number;
    onReady?: () => void;
    onError?: (error: unknown) => void;
  }

  export interface SubtitleOctopusEvent {
    Text?: string;
    Start?: number;
    Duration?: number;
    [key: string]: unknown;
  }

  export default class SubtitlesOctopus {
    constructor(options: SubtitleOctopusOptions);
    readonly canvas: HTMLCanvasElement;
    worker: Worker | null;
    debug: boolean;
    resize(width?: number, height?: number): void;
    setCurrentTime(time: number): void;
    getEvents(
      onSuccess: (events: SubtitleOctopusEvent[]) => void,
      onError: (error: unknown) => void,
    ): void;
    dispose(): void;
  }
}
