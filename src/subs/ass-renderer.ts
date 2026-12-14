import type { default as SubtitleOctopusType, SubtitleOctopusEvent } from '@jellyfin/libass-wasm';

// Fontsource WOFF1 is read by libass/FreeType. CSS uses the corresponding
// Fontsource WOFF/WOFF2 assets for DOM-rendered VTT/SRT captions.
function fredokaMediumWoffUrl(): string {
  return new URL('../assets/fredoka-latin-500-normal.woff', import.meta.url).href;
}

function libassWorkerUrl(): string {
  return new URL(`${import.meta.env.BASE_URL}libass/subtitles-octopus-worker.js`, import.meta.url).href;
}

export interface AssRendererOptions {
  host: HTMLElement;
  video: HTMLVideoElement;
  /** The player's existing offset convention (positive means later). */
  timeOffset?: number;
}

interface ActiveAssTrack {
  instance: SubtitleOctopusType;
  canvas: HTMLCanvasElement;
  content: string;
}

/**
 * Full libass-backed SSA/ASS renderer. The original ASS script goes to the
 * worker unchanged; libass owns author-defined styles, layout, override tags,
 * animation, drawings, karaoke, timing, and rasterization. VTT/SRT continue
 * through SubtitleRenderer. This worker build does not require cross-origin
 * isolation / SharedArrayBuffer, which is important for third-party embeds.
 */
export class AssSubtitleRenderer {
  private readonly host: HTMLElement;
  private readonly video: HTMLVideoElement;
  private active: ActiveAssTrack | null = null;
  private generation = 0;
  private destroyed = false;
  private timeOffset: number;
  private resizeObserver: ResizeObserver | null = null;
  private frameRequest: number | null = null;
  private animationFrame: number | null = null;
  private clockGeneration = 0;

  constructor(options: AssRendererOptions) {
    this.host = options.host;
    this.video = options.video;
    this.timeOffset = Number.isFinite(options.timeOffset) ? options.timeOffset! : 0;

    this.video.addEventListener('timeupdate', this.onVideoTimeUpdate);
    this.video.addEventListener('seeked', this.onVideoTimeUpdate);
    this.video.addEventListener('loadedmetadata', this.onVideoGeometryChange);
    this.video.addEventListener('playing', this.onVideoPlaying);
    this.video.addEventListener('pause', this.onVideoPaused);
    this.video.addEventListener('ratechange', this.onVideoTimeUpdate);

    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => this.resizeActiveTrack());
      this.resizeObserver.observe(this.host);
      this.resizeObserver.observe(this.video);
    }
  }

  /**
   * Prepare a separate canvas/worker first, then atomically replace the active
   * ASS track. A failed or stale load leaves the previous captions on screen.
   */
  async setTrack(content: string, isCurrent: () => boolean = () => true): Promise<boolean> {
    if (this.destroyed) return false;

    const generation = ++this.generation;
    const isActiveRequest = () => !this.destroyed && generation === this.generation && isCurrent();
    const canvas = document.createElement('canvas');
    canvas.className = 'elf-ass-canvas';
    canvas.dataset.assState = 'loading';
    canvas.setAttribute('aria-hidden', 'true');
    this.host.appendChild(canvas);
    const script = content.replace(/^\uFEFF/, '');
    let instance: SubtitleOctopusType | null = null;
    let initializationTimer: number | undefined;

    try {
      this.resizeCanvasElement(canvas);
      const fontUrl = fredokaMediumWoffUrl();
      const { default: SubtitlesOctopus } = await import('@jellyfin/libass-wasm');
      if (!isActiveRequest()) {
        canvas.remove();
        return false;
      }
      let resolveReady!: () => void;
      let rejectReady!: (error: unknown) => void;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });

      instance = new SubtitlesOctopus({
        canvas,
        workerUrl: libassWorkerUrl(),
        subContent: script,
        availableFonts: { fredoka: fontUrl, 'fredoka medium': fontUrl },
        fallbackFont: fontUrl,
        renderMode: 'wasm-blend',
        targetFps: 30,
        maxRenderHeight: 2160,
        libassMemoryLimit: 32,
        libassGlyphLimit: 1_000,
        onReady: resolveReady,
        onError: (error) => {
          // SubtitlesOctopus otherwise terminates and then throws from its
          // global worker error listener, turning a caption failure into a
          // page-level uncaught error. Let this transaction own cleanup.
          if (instance) instance.debug = true;
          rejectReady(error);
        },
      });
      initializationTimer = window.setTimeout(
        () => rejectReady(new Error('libass worker initialization timed out')),
        20_000,
      );
      await ready;
      window.clearTimeout(initializationTimer);
      initializationTimer = undefined;
      if (!isActiveRequest()) {
        instance.dispose();
        canvas.remove();
        return false;
      }

      const events = await getEvents(instance);
      if (!isActiveRequest()) {
        instance.dispose();
        canvas.remove();
        return false;
      }
      if (!events.length) throw new Error('no subtitle cues found');

      const previous = this.active;
      const next: ActiveAssTrack = { instance, canvas, content: script };
      this.active = next;
      canvas.dataset.assState = 'ready';
      this.resizeTrack(next);
      this.startClock(next);
      if (previous) this.disposeTrack(previous);
      return true;
    } catch (error) {
      if (initializationTimer !== undefined) window.clearTimeout(initializationTimer);
      if (instance?.worker) {
        try { instance.dispose(); } catch { /* failed workers can already be terminated */ }
      }
      canvas.remove();
      throw normalizeError(error);
    }
  }

  /** Keep libass synchronized with the video clock and the existing offset convention. */
  setTimeOffset(offset: number): void {
    this.timeOffset = Number.isFinite(offset) ? offset : 0;
    this.renderAtVideoTime();
  }

  async clear(): Promise<void> {
    this.generation++;
    this.stopClock();
    const active = this.active;
    this.active = null;
    if (active) this.disposeTrack(active);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation++;
    this.stopClock();
    this.video.removeEventListener('timeupdate', this.onVideoTimeUpdate);
    this.video.removeEventListener('seeked', this.onVideoTimeUpdate);
    this.video.removeEventListener('loadedmetadata', this.onVideoGeometryChange);
    this.video.removeEventListener('playing', this.onVideoPlaying);
    this.video.removeEventListener('pause', this.onVideoPaused);
    this.video.removeEventListener('ratechange', this.onVideoTimeUpdate);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    const active = this.active;
    this.active = null;
    if (active) this.disposeTrack(active);
  }

  private readonly onVideoTimeUpdate = (): void => this.renderAtVideoTime();

  private readonly onVideoGeometryChange = (): void => {
    this.resizeActiveTrack();
    this.renderAtVideoTime();
  };

  private readonly onVideoPlaying = (): void => {
    this.renderAtVideoTime();
    const active = this.active;
    if (!active) return;
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      if (this.frameRequest === null) this.scheduleVideoFrame(active, this.clockGeneration);
    } else {
      this.startAnimationClock();
    }
  };

  private readonly onVideoPaused = (): void => {
    if (this.frameRequest !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.frameRequest);
    }
    this.frameRequest = null;
    this.stopAnimationClock();
    this.renderAtVideoTime();
  };

  private renderAtVideoTime(mediaTime = this.video.currentTime): void {
    const active = this.active;
    if (!active || this.destroyed || !Number.isFinite(mediaTime)) return;
    active.instance.setCurrentTime(Math.max(0, mediaTime + this.timeOffset));
  }

  private startClock(track: ActiveAssTrack): void {
    this.stopClock();
    const generation = ++this.clockGeneration;
    this.renderAtVideoTime();
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this.scheduleVideoFrame(track, generation);
      return;
    }
    this.startAnimationClock(generation);
  }

  private scheduleVideoFrame(track: ActiveAssTrack, generation: number): void {
    if (typeof this.video.requestVideoFrameCallback !== 'function') return;
    const tick: VideoFrameRequestCallback = (_now, metadata) => {
      if (this.destroyed || this.active !== track || generation !== this.clockGeneration) return;
      this.frameRequest = null;
      this.resizeTrack(track);
      this.renderAtVideoTime(metadata.mediaTime);
      this.frameRequest = this.video.requestVideoFrameCallback(tick);
    };
    this.frameRequest = this.video.requestVideoFrameCallback(tick);
  }

  /** Fallback for browsers without requestVideoFrameCallback. */
  private startAnimationClock(generation = this.clockGeneration): void {
    if (typeof this.video.requestVideoFrameCallback === 'function' || this.video.paused || this.destroyed) return;
    if (this.animationFrame !== null) return;
    const tick = () => {
      this.animationFrame = null;
      if (this.destroyed || generation !== this.clockGeneration || this.video.paused) return;
      this.renderAtVideoTime();
      this.animationFrame = window.requestAnimationFrame(tick);
    };
    this.animationFrame = window.requestAnimationFrame(tick);
  }

  private stopAnimationClock(): void {
    if (this.animationFrame === null) return;
    window.cancelAnimationFrame(this.animationFrame);
    this.animationFrame = null;
  }

  private stopClock(): void {
    this.clockGeneration++;
    if (this.frameRequest !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.frameRequest);
    }
    this.frameRequest = null;
    this.stopAnimationClock();
  }

  private resizeActiveTrack(): void {
    const active = this.active;
    if (active) this.resizeTrack(active);
  }

  private resizeTrack(track: ActiveAssTrack): void {
    if (this.active !== track || this.destroyed) return;
    const { left, top, width, height } = this.videoContentBox();
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    track.canvas.style.left = `${left}px`;
    track.canvas.style.top = `${top}px`;
    track.canvas.style.width = `${width}px`;
    track.canvas.style.height = `${height}px`;
    const pixelWidth = Math.max(1, Math.round(width * ratio));
    const pixelHeight = Math.max(1, Math.round(height * ratio));
    if (track.canvas.width === pixelWidth && track.canvas.height === pixelHeight) return;
    track.canvas.width = pixelWidth;
    track.canvas.height = pixelHeight;
    track.instance.resize(pixelWidth, pixelHeight);
    track.instance.setCurrentTime(Math.max(0, this.video.currentTime + this.timeOffset));
  }

  private resizeCanvasElement(canvas: HTMLCanvasElement): void {
    canvas.style.cssText = [
      'position:absolute', 'z-index:4', 'pointer-events:none', 'max-width:none',
      'transition:opacity 0.12s ease',
    ].join(';');
    const box = this.videoContentBox();
    canvas.style.left = `${box.left}px`;
    canvas.style.top = `${box.top}px`;
    canvas.style.width = `${box.width}px`;
    canvas.style.height = `${box.height}px`;
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(box.width * ratio));
    canvas.height = Math.max(1, Math.round(box.height * ratio));
  }

  /** Match the actual video content rectangle inside an object-fit: contain box. */
  private videoContentBox(): { left: number; top: number; width: number; height: number } {
    const hostRect = this.host.getBoundingClientRect();
    const videoRect = this.video.getBoundingClientRect();
    const boxWidth = this.video.clientWidth || videoRect.width || this.host.clientWidth || 1280;
    const boxHeight = this.video.clientHeight || videoRect.height || this.host.clientHeight || 720;
    const sourceWidth = this.video.videoWidth;
    const sourceHeight = this.video.videoHeight;
    const objectFit = getComputedStyle(this.video).objectFit;
    let width = boxWidth;
    let height = boxHeight;
    let left = videoRect.left - hostRect.left;
    let top = videoRect.top - hostRect.top;

    if (sourceWidth > 0 && sourceHeight > 0 && (objectFit === 'contain' || objectFit === 'cover')) {
      const sourceRatio = sourceWidth / sourceHeight;
      const boxRatio = boxWidth / boxHeight;
      if (objectFit === 'contain') {
        if (boxRatio > sourceRatio) {
          width = boxHeight * sourceRatio;
          left += (boxWidth - width) / 2;
        } else {
          height = boxWidth / sourceRatio;
          top += (boxHeight - height) / 2;
        }
      } else if (boxRatio > sourceRatio) {
        height = boxWidth / sourceRatio;
        top -= (height - boxHeight) / 2;
      } else {
        width = boxHeight * sourceRatio;
        left -= (width - boxWidth) / 2;
      }
    }

    return { left, top, width: Math.max(1, width), height: Math.max(1, height) };
  }

  private disposeTrack(track: ActiveAssTrack): void {
    try { track.instance.dispose(); } catch { /* failed worker cleanup is best-effort */ }
    track.canvas.remove();
  }
}

async function getEvents(instance: SubtitleOctopusType): Promise<SubtitleOctopusEvent[]> {
  return new Promise((resolve, reject) => instance.getEvents(resolve, reject));
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === 'string') return new Error(error);
  if (error && typeof error === 'object' && 'message' in error) {
    return new Error(String((error as { message: unknown }).message));
  }
  return new Error('libass failed to initialize');
}
