import type { MouseEvent } from 'react';

import { startWindowResizeDragging, type ResizeDirection } from '../lib/tauri';

interface HandleSpec {
  direction: ResizeDirection;
  className: string;
}

const RESIZE_HANDLES: readonly HandleSpec[] = [
  { direction: 'North', className: 'top-0 left-2 right-2 h-1 cursor-ns-resize' },
  { direction: 'South', className: 'bottom-0 left-2 right-2 h-1 cursor-ns-resize' },
  { direction: 'West', className: 'left-0 top-2 bottom-2 w-1 cursor-ew-resize' },
  { direction: 'East', className: 'right-0 top-2 bottom-2 w-1 cursor-ew-resize' },
  { direction: 'NorthWest', className: 'top-0 left-0 h-2.5 w-2.5 cursor-nwse-resize' },
  { direction: 'NorthEast', className: 'top-0 right-0 h-2.5 w-2.5 cursor-nesw-resize' },
  { direction: 'SouthWest', className: 'bottom-0 left-0 h-2.5 w-2.5 cursor-nesw-resize' },
  { direction: 'SouthEast', className: 'bottom-0 right-0 h-2.5 w-2.5 cursor-nwse-resize' },
];

/** Invisible edge and corner drag zones enabling smooth frameless window resizing across OSes. */
export function ResizeHandles() {
  const handleMouseDown = (direction: ResizeDirection) => (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    void startWindowResizeDragging(direction);
  };

  return (
    <>
      {RESIZE_HANDLES.map(({ direction, className }) => (
        <div
          key={direction}
          aria-hidden="true"
          className={`fixed z-50 select-none ${className}`}
          onMouseDown={handleMouseDown(direction)}
        />
      ))}
    </>
  );
}
