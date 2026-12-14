// A stylus can dispatch a compatibility mousedown. Keep only the metadata
// needed to match it to the preceding pointerdown, even without telemetry.
let pointer = { type: "mouse", id: -1, time: -Infinity };
if (typeof document !== "undefined") {
  document.addEventListener(
    "pointerdown",
    (event) => {
      pointer = {
        type: event.pointerType,
        id: event.pointerId,
        time: event.timeStamp,
      };
    },
    { passive: true, capture: true },
  );
}

/** @param {MouseEvent | TouchEvent} event */
export function drawingPointerFor(event) {
  if (
    Math.abs(event.timeStamp - pointer.time) < 50 &&
    !("touches" in event && pointer.type === "mouse")
  )
    return pointer;
  return { type: "touches" in event ? "touch" : "mouse", id: -1 };
}
