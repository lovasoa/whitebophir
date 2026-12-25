// One queue per board. Measurements finish before any preview writes.
// Invalidating a preview during paint schedules it for the next frame.
export function createPreviewQueue() {
  /** @typedef {{paint: () => void, measure?: () => void}} Preview */
  let pending = /** @type {Set<Preview>} */ (new Set());
  let frame = 0;
  let painting = /** @type {Set<Preview> | null} */ (null);

  function paint() {
    frame = 0;
    const ready = pending;
    painting = ready;
    pending = new Set();
    for (const preview of ready) {
      try {
        preview.measure?.();
      } catch (error) {
        ready.delete(preview);
        reportError(error);
      }
    }
    for (const preview of ready) {
      try {
        preview.paint();
      } catch (error) {
        reportError(error);
      }
    }
    painting = null;
  }

  /** @param {Preview} preview */
  return function createPreview(preview) {
    return {
      invalidate() {
        pending.add(preview);
        if (!frame) frame = window.requestAnimationFrame(paint);
      },
      cancel() {
        painting?.delete(preview);
        pending.delete(preview);
        if (frame && !pending.size) {
          window.cancelAnimationFrame(frame);
          frame = 0;
        }
      },
    };
  };
}
