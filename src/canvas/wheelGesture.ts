export type WheelAction =
  | { type: 'pan'; dx: number; dy: number }
  | { type: 'zoom'; factor: number };

interface ExtendedWheelEvent extends WheelEvent {
  readonly wheelDelta?: number;
  readonly wheelDeltaX?: number;
  readonly wheelDeltaY?: number;
}

type GestureMode = 'trackpad' | 'mouse-wheel';

const GESTURE_SESSION_TIMEOUT_MS = 180;
const LINE_HEIGHT_PX = 32;
const MAX_CLAMPED_DELTA = 240;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeWheelDelta(
  event: WheelEvent,
  viewportHeight: number,
): { dx: number; dy: number } {
  let unit = 1;
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
    unit = LINE_HEIGHT_PX;
  } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
    unit = Math.max(1, viewportHeight);
  }
  return {
    dx: clamp(event.deltaX * unit, -MAX_CLAMPED_DELTA, MAX_CLAMPED_DELTA),
    dy: clamp(event.deltaY * unit, -MAX_CLAMPED_DELTA, MAX_CLAMPED_DELTA),
  };
}

/**
 * Stateful heuristic classifier distinguishing:
 *   1. Trackpad pinch-to-zoom / Ctrl+wheel zoom
 *   2. Discrete mouse wheel zoom (across Windows, macOS, and Linux/Wayland)
 *   3. Trackpad two-finger pan (including inertial momentum)
 *   4. Shift+wheel horizontal pan
 */
export class WheelGestureClassifier {
  private lastEventTime = 0;
  private activeMode: GestureMode | null = null;
  private trackpadEventsInSession = 0;

  classify(event: WheelEvent, viewportHeight: number): WheelAction | null {
    const ext = event as ExtendedWheelEvent;
    const now = performance.now();
    const elapsed = now - this.lastEventTime;
    const isContinuation = elapsed <= GESTURE_SESSION_TIMEOUT_MS;

    if (!isContinuation) {
      this.activeMode = null;
      this.trackpadEventsInSession = 0;
    }

    const { dx, dy } = normalizeWheelDelta(event, viewportHeight);
    this.lastEventTime = now;

    if (dx === 0 && dy === 0) {
      return null;
    }

    // 1. Pinch-to-zoom (ctrlKey on Chrome/Firefox/Edge/Safari) or Cmd+wheel
    if (event.ctrlKey || event.metaKey) {
      const isDiscreteCtrlWheel =
        event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
        (typeof ext.wheelDeltaY === 'number' &&
          ext.wheelDeltaY !== 0 &&
          Math.abs(ext.wheelDeltaY) % 120 === 0 &&
          Math.abs(dy) >= 40);
      const sensitivity = isDiscreteCtrlWheel ? 0.0022 : 0.01;
      return { type: 'zoom', factor: Math.exp(-dy * sensitivity) };
    }

    // 2. Shift + wheel -> horizontal pan
    if (event.shiftKey) {
      return {
        type: 'pan',
        dx: dx !== 0 ? dx : dy,
        dy: dx !== 0 ? dy : 0,
      };
    }

    // 3. Classify mouse wheel (zoom) vs trackpad 2-finger scroll (pan)
    const mode = this.resolveMode(ext, elapsed, isContinuation);
    this.activeMode = mode;
    if (mode === 'trackpad') {
      this.trackpadEventsInSession += 1;
      return { type: 'pan', dx, dy };
    }

    return { type: 'zoom', factor: Math.exp(-dy * 0.0022) };
  }

  private resolveMode(
    event: ExtendedWheelEvent,
    elapsedMs: number,
    isContinuation: boolean,
  ): GestureMode {
    // Non-pixel deltaMode (LINE / PAGE) is always a discrete mouse wheel
    if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) {
      return 'mouse-wheel';
    }

    // Any horizontal delta without Shift is a strong 2-finger trackpad signal
    if (event.deltaX !== 0) {
      return 'trackpad';
    }

    // If a confirmed trackpad pan session is already underway, keep it locked
    // so inertial momentum or fast vertical flicks don't flip into zoom mid-scroll
    if (
      isContinuation &&
      this.activeMode === 'trackpad' &&
      this.trackpadEventsInSession >= 2
    ) {
      return 'trackpad';
    }

    // Positive mouse-wheel signal: Chromium/WebKit wheelDeltaY is an exact multiple of 120
    const wheelDeltaY = event.wheelDeltaY;
    if (
      typeof wheelDeltaY === 'number' &&
      wheelDeltaY !== 0 &&
      Math.abs(wheelDeltaY) % 120 === 0
    ) {
      return 'mouse-wheel';
    }

    const absY = Math.abs(event.deltaY);

    // Positive mouse-wheel signal: large integer vertical step (>= 48px, e.g. 53/100/120)
    if (Number.isInteger(event.deltaY) && absY >= 48) {
      return 'mouse-wheel';
    }

    // Stay in mouse-wheel mode during continuous mouse wheel turns (e.g. smooth-scroll / Wayland hi-res mice)
    if (isContinuation && this.activeMode === 'mouse-wheel') {
      return 'mouse-wheel';
    }

    // Discrete-cadence vertical step (e.g. Wayland/macOS mouse wheels with 24..47px or non-120 wheelDelta)
    if (absY >= 24 && (!isContinuation || elapsedMs >= 30)) {
      return 'mouse-wheel';
    }

    // Fine continuous pixel scroll (< 24px or high-frequency stream) -> trackpad pan
    return 'trackpad';
  }
}
