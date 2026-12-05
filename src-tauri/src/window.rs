use tauri::{LogicalSize, Size, WebviewWindow};

/// Default launcher window width in logical pixels.
pub const DEFAULT_WINDOW_WIDTH: f64 = 800.0;
/// Default launcher window height in logical pixels.
pub const DEFAULT_WINDOW_HEIGHT: f64 = 730.0;
/// Minimum launcher window width in logical pixels.
pub const MIN_WINDOW_WIDTH: f64 = 680.0;
/// Minimum launcher window height in logical pixels.
pub const MIN_WINDOW_HEIGHT: f64 = 540.0;
/// Maximum fraction of a monitor's logical work area occupied on initial launch.
pub const MAX_MONITOR_OCCUPANCY: f64 = 0.90;

/// Computes an initial logical window size that fits comfortably inside the monitor's work area.
pub fn clamped_window_size(
    desired_width: f64,
    desired_height: f64,
    work_area_width: f64,
    work_area_height: f64,
) -> (f64, f64) {
    let max_width = (work_area_width * MAX_MONITOR_OCCUPANCY).floor();
    let max_height = (work_area_height * MAX_MONITOR_OCCUPANCY).floor();

    let width = if desired_width <= max_width {
        desired_width
    } else if max_width >= MIN_WINDOW_WIDTH {
        max_width
    } else {
        max_width.max(1.0)
    };

    let height = if desired_height <= max_height {
        desired_height
    } else if max_height >= MIN_WINDOW_HEIGHT {
        max_height
    } else {
        max_height.max(1.0)
    };

    (width, height)
}

/// Adjusts the initial window size if the current monitor's work area is smaller than the default.
pub fn fit_window_to_monitor(window: &WebviewWindow) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };

    let scale = monitor.scale_factor();
    if scale <= 0.0 {
        return;
    }

    let work_area = monitor.work_area();
    let logical_work_width = f64::from(work_area.size.width) / scale;
    let logical_work_height = f64::from(work_area.size.height) / scale;

    let (target_width, target_height) = clamped_window_size(
        DEFAULT_WINDOW_WIDTH,
        DEFAULT_WINDOW_HEIGHT,
        logical_work_width,
        logical_work_height,
    );

    if (target_width - DEFAULT_WINDOW_WIDTH).abs() > f64::EPSILON
        || (target_height - DEFAULT_WINDOW_HEIGHT).abs() > f64::EPSILON
    {
        if let Err(err) =
            window.set_size(Size::Logical(LogicalSize::new(target_width, target_height)))
        {
            log::warn!("Failed to clamp initial window size: {err}");
        }
        if let Err(err) = window.center() {
            log::warn!("Failed to re-center clamped window: {err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_default_size_on_standard_desktop_monitors() {
        let (w, h) = clamped_window_size(800.0, 730.0, 1920.0, 1040.0);
        assert_eq!((w, h), (800.0, 730.0));
    }

    #[test]
    fn clamps_height_on_scaled_1080p_laptop() {
        // 1920x1080 at 150% scaling minus taskbar leaves ~1280x680 logical work area.
        let (w, h) = clamped_window_size(800.0, 730.0, 1280.0, 680.0);
        assert_eq!(w, 800.0);
        assert_eq!(h, 612.0);
    }

    #[test]
    fn clamps_both_dimensions_on_very_small_display() {
        let (w, h) = clamped_window_size(800.0, 730.0, 640.0, 480.0);
        assert_eq!(w, 576.0);
        assert_eq!(h, 432.0);
    }
}
