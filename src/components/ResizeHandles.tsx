import { useEffect, useRef, type MouseEvent } from 'react';

import {
  applyWindowBounds,
  getWindowBoundsAndScale,
  isMacOsPlatform,
  startWindowResizeDragging,
  type ResizeDirection,
  type WindowBoundsAndScale,
} from '../lib/tauri';

export const MIN_LOGICAL_WIDTH = 680;
export const MAX_LOGICAL_WIDTH = 1100;
export const MIN_LOGICAL_HEIGHT = 540;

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

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Computes clamped physical window outer bounds for a programmatic edge/corner resize drag.
 * Deltas are in logical (CSS screen) pixels; initial and returned bounds are in physical pixels.
 */
export function computeResizedBounds(
  initial: WindowBoundsAndScale,
  direction: ResizeDirection,
  deltaLogicalX: number,
  deltaLogicalY: number,
): { x: number; y: number; width: number; height: number } {
  const scale =
    Number.isFinite(initial.scaleFactor) && initial.scaleFactor > 0 ? initial.scaleFactor : 1;
  const initialLogicalX = initial.x / scale;
  const initialLogicalY = initial.y / scale;
  const initialLogicalWidth = initial.width / scale;
  const initialLogicalHeight = initial.height / scale;

  let nextX = initialLogicalX;
  let nextY = initialLogicalY;
  let nextWidth = initialLogicalWidth;
  let nextHeight = initialLogicalHeight;

  const hasEast = direction === 'East' || direction === 'NorthEast' || direction === 'SouthEast';
  const hasWest = direction === 'West' || direction === 'NorthWest' || direction === 'SouthWest';
  const hasSouth = direction === 'South' || direction === 'SouthEast' || direction === 'SouthWest';
  const hasNorth = direction === 'North' || direction === 'NorthEast' || direction === 'NorthWest';

  if (hasEast) {
    nextWidth = clamp(initialLogicalWidth + deltaLogicalX, MIN_LOGICAL_WIDTH, MAX_LOGICAL_WIDTH);
  }
  if (hasWest) {
    const clampedWidth = clamp(
      initialLogicalWidth - deltaLogicalX,
      MIN_LOGICAL_WIDTH,
      MAX_LOGICAL_WIDTH,
    );
    nextX = initialLogicalX + (initialLogicalWidth - clampedWidth);
    nextWidth = clampedWidth;
  }
  if (hasSouth) {
    nextHeight = Math.max(MIN_LOGICAL_HEIGHT, initialLogicalHeight + deltaLogicalY);
  }
  if (hasNorth) {
    const clampedHeight = Math.max(MIN_LOGICAL_HEIGHT, initialLogicalHeight - deltaLogicalY);
    nextY = initialLogicalY + (initialLogicalHeight - clampedHeight);
    nextHeight = clampedHeight;
  }

  return {
    x: Math.round(nextX * scale),
    y: Math.round(nextY * scale),
    width: Math.round(nextWidth * scale),
    height: Math.round(nextHeight * scale),
  };
}

/** Invisible edge and corner drag zones enabling smooth frameless window resizing across OSes. */
export function ResizeHandles() {
  const cleanupRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const startProgrammaticResize = (
    direction: ResizeDirection,
    startScreenX: number,
    startScreenY: number,
  ) => {
    cleanupRef.current?.();

    let cancelled = false;
    let rafId: number | null = null;
    let initialBounds: WindowBoundsAndScale | null = null;
    let latestPoint: { screenX: number; screenY: number } | null = null;

    const cleanup = () => {
      if (cancelled) {
        return;
      }
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      window.removeEventListener('blur', handleMouseUp);
      if (cleanupRef.current === cleanup) {
        cleanupRef.current = null;
      }
    };

    const scheduleApply = () => {
      if (cancelled || !initialBounds || !latestPoint || rafId !== null) {
        return;
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (cancelled || !initialBounds || !latestPoint) {
          return;
        }
        const next = computeResizedBounds(
          initialBounds,
          direction,
          latestPoint.screenX - startScreenX,
          latestPoint.screenY - startScreenY,
        );
        void applyWindowBounds(next.x, next.y, next.width, next.height);
      });
    };

    const handleMouseMove = (moveEvent: globalThis.MouseEvent) => {
      if (cancelled) {
        return;
      }
      latestPoint = { screenX: moveEvent.screenX, screenY: moveEvent.screenY };
      scheduleApply();
    };

    const handleMouseUp = () => {
      cleanup();
    };

    cleanupRef.current = cleanup;
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    window.addEventListener('blur', handleMouseUp);

    void Promise.resolve(getWindowBoundsAndScale())
      .then((bounds) => {
        if (cancelled) {
          return;
        }
        if (!bounds) {
          cleanup();
          return;
        }
        initialBounds = bounds;
        if (latestPoint) {
          scheduleApply();
        }
      })
      .catch(() => {
        cleanup();
      });
  };

  const handleMouseDown = (direction: ResizeDirection) => (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    const startScreenX = event.screenX;
    const startScreenY = event.screenY;

    if (isMacOsPlatform()) {
      startProgrammaticResize(direction, startScreenX, startScreenY);
      return;
    }

    let releasedBeforeFallback = false;
    const markReleased = () => {
      releasedBeforeFallback = true;
    };
    window.addEventListener('mouseup', markReleased, { once: true });

    void Promise.resolve(startWindowResizeDragging(direction))
      .then((started) => {
        window.removeEventListener('mouseup', markReleased);
        if (!started && !releasedBeforeFallback && mountedRef.current) {
          startProgrammaticResize(direction, startScreenX, startScreenY);
        }
      })
      .catch(() => {
        window.removeEventListener('mouseup', markReleased);
        if (!releasedBeforeFallback && mountedRef.current) {
          startProgrammaticResize(direction, startScreenX, startScreenY);
        }
      });
  };

  return (
    <>
      {RESIZE_HANDLES.map(({ direction, className }) => (
        <div
          key={direction}
          data-resize-direction={direction}
          aria-hidden="true"
          className={`fixed z-50 select-none ${className}`}
          onMouseDown={handleMouseDown(direction)}
        />
      ))}
    </>
  );
}
