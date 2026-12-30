import { fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as tauri from '../lib/tauri';
import type { ResizeDirection, WindowBoundsAndScale } from '../lib/tauri';
import {
  computeResizedBounds,
  MAX_LOGICAL_WIDTH,
  MIN_LOGICAL_HEIGHT,
  MIN_LOGICAL_WIDTH,
  ResizeHandles,
} from './ResizeHandles';

vi.mock('../lib/tauri', () => ({
  isMacOsPlatform: vi.fn(),
  startWindowResizeDragging: vi.fn(),
  getWindowBoundsAndScale: vi.fn(),
  applyWindowBounds: vi.fn(),
}));

describe('computeResizedBounds', () => {
  const initial: WindowBoundsAndScale = {
    x: 200,
    y: 300,
    width: 1600, // 800 logical @ 2x
    height: 1400, // 700 logical @ 2x
    scaleFactor: 2,
  };

  it('computes resized bounds for all 8 directions with scale factor', () => {
    // East: grow +50 logical
    expect(computeResizedBounds(initial, 'East', 50, 40)).toEqual({
      x: 200,
      y: 300,
      width: 1700,
      height: 1400,
    });

    // South: grow +50 logical
    expect(computeResizedBounds(initial, 'South', 40, 50)).toEqual({
      x: 200,
      y: 300,
      width: 1600,
      height: 1500,
    });

    // West: drag left (-50 logical) -> x moves left by 100 physical, width grows by 100 physical
    expect(computeResizedBounds(initial, 'West', -50, 40)).toEqual({
      x: 100,
      y: 300,
      width: 1700,
      height: 1400,
    });

    // North: drag up (-50 logical) -> y moves up by 100 physical, height grows by 100 physical
    expect(computeResizedBounds(initial, 'North', 40, -50)).toEqual({
      x: 200,
      y: 200,
      width: 1600,
      height: 1500,
    });

    // SouthEast: grow both
    expect(computeResizedBounds(initial, 'SouthEast', 60, 80)).toEqual({
      x: 200,
      y: 300,
      width: 1720,
      height: 1560,
    });

    // NorthWest: grow both toward top-left
    expect(computeResizedBounds(initial, 'NorthWest', -60, -80)).toEqual({
      x: 80,
      y: 140,
      width: 1720,
      height: 1560,
    });

    // NorthEast: grow right and up
    expect(computeResizedBounds(initial, 'NorthEast', 60, -80)).toEqual({
      x: 200,
      y: 140,
      width: 1720,
      height: 1560,
    });

    // SouthWest: grow left and down
    expect(computeResizedBounds(initial, 'SouthWest', -60, 80)).toEqual({
      x: 80,
      y: 300,
      width: 1720,
      height: 1560,
    });
  });

  it('clamps logical width to [680, 1100] and logical height to >= 540 while anchoring opposite edges', () => {
    // East clamp min and max
    expect(computeResizedBounds(initial, 'East', -500, 0).width).toBe(MIN_LOGICAL_WIDTH * 2);
    expect(computeResizedBounds(initial, 'East', 500, 0).width).toBe(MAX_LOGICAL_WIDTH * 2);

    // West clamp min: right edge stays anchored at 200 + 1600 = 1800
    const westMin = computeResizedBounds(initial, 'West', 500, 0);
    expect(westMin.width).toBe(MIN_LOGICAL_WIDTH * 2);
    expect(westMin.x + westMin.width).toBe(1800);

    // West clamp max: right edge stays anchored at 1800
    const westMax = computeResizedBounds(initial, 'West', -500, 0);
    expect(westMax.width).toBe(MAX_LOGICAL_WIDTH * 2);
    expect(westMax.x + westMax.width).toBe(1800);

    // South clamp min
    expect(computeResizedBounds(initial, 'South', 0, -500).height).toBe(MIN_LOGICAL_HEIGHT * 2);

    // North clamp min: bottom edge stays anchored at 300 + 1400 = 1700
    const northMin = computeResizedBounds(initial, 'North', 0, 500);
    expect(northMin.height).toBe(MIN_LOGICAL_HEIGHT * 2);
    expect(northMin.y + northMin.height).toBe(1700);
  });
});

describe('ResizeHandles', () => {
  let rafCallbacks: FrameRequestCallback[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    rafCallbacks = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function flushAnimationFrames() {
    const callbacks = rafCallbacks;
    rafCallbacks = [];
    for (const cb of callbacks) {
      cb(performance.now());
    }
  }

  function getHandle(container: HTMLElement, direction: ResizeDirection): HTMLElement {
    const el = container.querySelector<HTMLElement>(`[data-resize-direction="${direction}"]`);
    if (!el) {
      throw new Error(`Handle not found for ${direction}`);
    }
    return el;
  }

  it('uses native startWindowResizeDragging on non-macOS when supported', async () => {
    vi.mocked(tauri.isMacOsPlatform).mockReturnValue(false);
    vi.mocked(tauri.startWindowResizeDragging).mockResolvedValue(true);

    const { container } = render(<ResizeHandles />);
    const eastHandle = getHandle(container, 'East');

    // Non-left button is ignored
    fireEvent.mouseDown(eastHandle, { button: 2, screenX: 100, screenY: 100 });
    expect(tauri.startWindowResizeDragging).not.toHaveBeenCalled();

    fireEvent.mouseDown(eastHandle, { button: 0, screenX: 100, screenY: 100 });
    await waitFor(() => {
      expect(tauri.startWindowResizeDragging).toHaveBeenCalledWith('East');
    });
    expect(tauri.getWindowBoundsAndScale).not.toHaveBeenCalled();
  });

  it('falls back to programmatic resize when native resize returns false', async () => {
    vi.mocked(tauri.isMacOsPlatform).mockReturnValue(false);
    vi.mocked(tauri.startWindowResizeDragging).mockResolvedValue(false);
    vi.mocked(tauri.getWindowBoundsAndScale).mockResolvedValue({
      x: 100,
      y: 100,
      width: 800,
      height: 700,
      scaleFactor: 1,
    });
    vi.mocked(tauri.applyWindowBounds).mockResolvedValue(undefined);

    const { container } = render(<ResizeHandles />);
    fireEvent.mouseDown(getHandle(container, 'SouthEast'), {
      button: 0,
      screenX: 500,
      screenY: 500,
    });

    await waitFor(() => {
      expect(tauri.getWindowBoundsAndScale).toHaveBeenCalledTimes(1);
    });

    fireEvent.mouseMove(window, { screenX: 550, screenY: 560 });
    flushAnimationFrames();

    expect(tauri.applyWindowBounds).toHaveBeenCalledWith(100, 100, 850, 760);

    // Mouseup stops further resize updates
    fireEvent.mouseUp(window);
    vi.mocked(tauri.applyWindowBounds).mockClear();
    fireEvent.mouseMove(window, { screenX: 600, screenY: 600 });
    flushAnimationFrames();
    expect(tauri.applyWindowBounds).not.toHaveBeenCalled();
  });

  it('goes directly to programmatic resize on macOS and cleans up on unmount', async () => {
    vi.mocked(tauri.isMacOsPlatform).mockReturnValue(true);
    vi.mocked(tauri.getWindowBoundsAndScale).mockResolvedValue({
      x: 200,
      y: 200,
      width: 1600,
      height: 1400,
      scaleFactor: 2,
    });
    vi.mocked(tauri.applyWindowBounds).mockResolvedValue(undefined);

    const { container, unmount } = render(<ResizeHandles />);
    fireEvent.mouseDown(getHandle(container, 'NorthWest'), {
      button: 0,
      screenX: 300,
      screenY: 300,
    });

    expect(tauri.startWindowResizeDragging).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(tauri.getWindowBoundsAndScale).toHaveBeenCalledTimes(1);
    });

    fireEvent.mouseMove(window, { screenX: 280, screenY: 270 });
    flushAnimationFrames();
    expect(tauri.applyWindowBounds).toHaveBeenCalledWith(160, 140, 1640, 1460);

    // Unmount cleans up listeners
    unmount();
    vi.mocked(tauri.applyWindowBounds).mockClear();
    fireEvent.mouseMove(window, { screenX: 200, screenY: 200 });
    flushAnimationFrames();
    expect(tauri.applyWindowBounds).not.toHaveBeenCalled();
  });
});
