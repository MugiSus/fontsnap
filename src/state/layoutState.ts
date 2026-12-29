import { createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import type { Accessor, Setter } from 'solid-js';
import type { DockSide } from '../types/layout.ts';
import { DOCK_OPTIONS, isDockSide } from '../types/layout.ts';

const DOCK_STORAGE_KEY = 'fontsnap:dock-side';

function getInitialDockSide(): DockSide {
  if (typeof window === 'undefined') return 'left';
  try {
    const saved = window.localStorage.getItem(DOCK_STORAGE_KEY);
    if (isDockSide(saved)) return saved;
  } catch {
    // Ignore storage errors
  }
  return window.innerWidth >= 1280 ? 'left' : 'bottom';
}

export interface LayoutState {
  shuffleSnapEnabled: Accessor<boolean>;
  setShuffleSnapEnabled: Setter<boolean>;
  fisheyeEnabled: Accessor<boolean>;
  setFisheyeEnabled: Setter<boolean>;
  effectiveDock: Accessor<DockSide>;
  visibleDockOptions: Accessor<readonly { side: DockSide; label: string }[]>;
  setDockSide: (side: DockSide) => void;
  menuOpen: Accessor<boolean>;
  setMenuOpen: Setter<boolean>;
  toolbarHidden: Accessor<boolean>;
  toggleToolbar: () => void;
  isFullscreen: Accessor<boolean>;
  fullscreenSupported: boolean;
  toggleFullscreen: () => void;
}

export function createLayoutState(): LayoutState {
  const [shuffleSnapEnabled, setShuffleSnapEnabled] = createSignal(true);
  const [fisheyeEnabled, setFisheyeEnabled] = createSignal(true);
  const [dockSide, setDockSideSignal] =
    createSignal<DockSide>(getInitialDockSide());
  const [canSideDock, setCanSideDock] = createSignal(
    typeof window !== 'undefined' ? window.innerWidth >= 640 : true,
  );
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [toolbarHidden, setToolbarHidden] = createSignal(false);
  const [isFullscreen, setIsFullscreen] = createSignal(
    typeof document !== 'undefined' && Boolean(document.fullscreenElement),
  );
  const fullscreenSupported =
    typeof document !== 'undefined' && Boolean(document.fullscreenEnabled);

  const setDockSide = (side: DockSide) => {
    setDockSideSignal(side);
    try {
      window.localStorage.setItem(DOCK_STORAGE_KEY, side);
    } catch {
      // Ignore storage errors
    }
  };

  const toggleToolbar = () => setToolbarHidden((v) => !v);

  const toggleFullscreen = () => {
    if (!fullscreenSupported) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen().catch(() => {});
    }
  };

  const effectiveDock = createMemo<DockSide>(() => {
    const side = dockSide();
    if (!canSideDock() && (side === 'left' || side === 'right')) {
      return 'bottom';
    }
    return side;
  });

  const visibleDockOptions = createMemo(() =>
    canSideDock()
      ? DOCK_OPTIONS
      : DOCK_OPTIONS.filter(
          (opt) => opt.side === 'bottom' || opt.side === 'hidden',
        ),
  );

  onMount(() => {
    const mq = window.matchMedia('(min-width: 640px)');
    const syncSideDock = () => setCanSideDock(mq.matches);
    syncSideDock();
    mq.addEventListener('change', syncSideDock);

    const syncFullscreen = () =>
      setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', syncFullscreen);

    onCleanup(() => {
      mq.removeEventListener('change', syncSideDock);
      document.removeEventListener('fullscreenchange', syncFullscreen);
    });
  });

  return {
    shuffleSnapEnabled,
    setShuffleSnapEnabled,
    fisheyeEnabled,
    setFisheyeEnabled,
    effectiveDock,
    visibleDockOptions,
    setDockSide,
    menuOpen,
    setMenuOpen,
    toolbarHidden,
    toggleToolbar,
    isFullscreen,
    fullscreenSupported,
    toggleFullscreen,
  };
}
