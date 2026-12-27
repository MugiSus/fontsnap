export type DockSide = 'left' | 'bottom' | 'right' | 'hidden';

export function isDockSide(value: unknown): value is DockSide {
  return (
    value === 'left' ||
    value === 'bottom' ||
    value === 'right' ||
    value === 'hidden'
  );
}

export const DOCK_OPTIONS: readonly { side: DockSide; label: string }[] = [
  { side: 'left', label: 'Dock to left' },
  { side: 'bottom', label: 'Dock to bottom' },
  { side: 'right', label: 'Dock to right' },
  { side: 'hidden', label: 'Hide panel' },
];
