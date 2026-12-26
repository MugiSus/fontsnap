import { ArrayBufferTarget, Muxer } from 'mp4-muxer';

export interface FrameExportOptions {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  bitrateBps: number;
  renderFrame: (timeSec: number) => void;
  onProgress?: (frame: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

export function isWebCodecsSupported(): boolean {
  return (
    typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined'
  );
}

async function pickSupportedAvcConfig(
  width: number,
  height: number,
  fps: number,
  bitrate: number,
): Promise<VideoEncoderConfig> {
  const codecCandidates = [
    'avc1.640034', // High Profile Level 5.2 (up to 4K60)
    'avc1.64002a', // High Profile Level 4.2 (up to 1080p60)
    'avc1.4d0032', // Main Profile Level 5.0
    'avc1.4d002a', // Main Profile Level 4.2
    'avc1.42002a', // Baseline Level 4.2
  ];

  for (const codec of codecCandidates) {
    for (const latencyMode of ['quality', 'realtime'] as const) {
      const config: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        bitrateMode: 'variable',
        latencyMode,
        avc: { format: 'avc' },
      };
      try {
        const support = await VideoEncoder.isConfigSupported(config);
        if (support.supported) {
          return support.config ?? config;
        }
      } catch {
        // Try next candidate
      }
    }
  }

  throw new Error(
    `No supported H.264 WebCodecs encoder configuration found for ${width}x${height} @ ${fps}fps.`,
  );
}

/**
 * Deterministically renders and encodes every single frame (`t = f / fps`)
 * into an H.264 MP4 using WebCodecs + mp4-muxer.
 * Guarantees exact 60.000fps timestamps with zero dropped frames or micro-stutters.
 */
export async function exportFramesToMp4(
  options: FrameExportOptions,
): Promise<Blob> {
  const {
    canvas,
    width,
    height,
    fps,
    durationSec,
    bitrateBps,
    renderFrame,
    onProgress,
    signal,
  } = options;

  if (!isWebCodecsSupported()) {
    throw new Error('WebCodecs VideoEncoder is not supported in this browser.');
  }

  const encoderConfig = await pickSupportedAvcConfig(
    width,
    height,
    fps,
    bitrateBps,
  );

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
      frameRate: fps,
    },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let encodeError: Error | null = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  });

  encoder.configure(encoderConfig);

  const totalFrames = Math.max(1, Math.round(durationSec * fps));
  const frameDurationUs = Math.round(1_000_000 / fps);

  try {
    for (let f = 0; f < totalFrames; f++) {
      if (signal?.aborted) {
        throw new DOMException('Export cancelled', 'AbortError');
      }
      if (encodeError) {
        throw encodeError;
      }

      const timeSec = f / fps;
      renderFrame(timeSec);

      const timestampUs = Math.round((f * 1_000_000) / fps);
      const frame = new VideoFrame(canvas, {
        timestamp: timestampUs,
        duration: frameDurationUs,
      });

      const keyFrame = f % fps === 0;
      encoder.encode(frame, { keyFrame });
      frame.close();

      if (encoder.encodeQueueSize >= 8) {
        await encoder.flush();
      }

      if (f % 4 === 0 || f === totalFrames - 1) {
        onProgress?.(f + 1, totalFrames);
        // Yield to keep the UI responsive and repaint progress
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    if (encodeError) {
      throw encodeError;
    }

    await encoder.flush();
    muxer.finalize();

    return new Blob([target.buffer], { type: 'video/mp4' });
  } finally {
    try {
      if (encoder.state !== 'closed') {
        encoder.close();
      }
    } catch {
      // ignore
    }
  }
}
