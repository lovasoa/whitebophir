/** @param {number} a @param {number} b */
export function ellipseCenter(a, b) {
  return Math.round((a + b) / 2);
}

/** @param {number} a @param {number} b */
export function ellipseRadius(a, b) {
  return Math.abs(a - b) / 2;
}
