const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export const CREATOR_ID_MAX_AGE_MS = 300000;
export const CREATOR_PREFIX_BY_TOOL = Object.freeze({
  pencil: "l",
  "straight-line": "s",
  rectangle: "r",
  ellipse: "e",
  text: "t",
});
/** @type {Readonly<Record<string, string>>} */
export const CREATOR_PREFIX_BY_TAG = Object.freeze({
  path: CREATOR_PREFIX_BY_TOOL.pencil,
  line: CREATOR_PREFIX_BY_TOOL["straight-line"],
  rect: CREATOR_PREFIX_BY_TOOL.rectangle,
  ellipse: CREATOR_PREFIX_BY_TOOL.ellipse,
  text: CREATOR_PREFIX_BY_TOOL.text,
});

/** @param {number} value @param {number} width */
function encode(value, width) {
  let result = "";
  for (let i = 0; i < width; i++) {
    result = ALPHABET[value % 64] + result;
    value = Math.floor(value / 64);
  }
  return result;
}

/** @param {string} id */
export function decodeCreatorId(id) {
  if (
    typeof id !== "string" ||
    !/^[lrest][A-Za-z0-9_-]{19}[AEIMQUYcgkosw048]$/.test(id)
  )
    return null;
  let timestamp = 0;
  for (let i = 1; i < 8; i++)
    timestamp = timestamp * 64 + ALPHABET.indexOf(id.charAt(i));
  return { prefix: id[0], timestamp, alias: id.slice(10) };
}

/** @param {number} initialCounter */
export function createCreatorIdGenerator(initialCounter) {
  let counter = initialCounter & 0xfff;
  let logicalTime = -1;
  let usedAtTime = 0;
  return {
    /** @param {number} timestamp */
    resync(timestamp) {
      if (logicalTime > timestamp + CREATOR_ID_MAX_AGE_MS) {
        logicalTime = timestamp;
        usedAtTime = 0;
      }
    },
    /** @param {string} prefix @param {number} timestamp @param {string} alias */
    generate(prefix, timestamp, alias) {
      if (
        !/^[lrest]$/.test(prefix) ||
        !/^[A-Za-z0-9_-]{10}[AEIMQUYcgkosw048]$/.test(alias) ||
        !Number.isSafeInteger(timestamp) ||
        timestamp < 0 ||
        timestamp >= 2 ** 42
      )
        throw new Error("Invalid creator ID input");
      if (timestamp > logicalTime) {
        logicalTime = timestamp;
        usedAtTime = 0;
      }
      if (usedAtTime === 4096) {
        logicalTime++;
        usedAtTime = 0;
      }
      if (logicalTime >= 2 ** 42)
        throw new Error("Creator ID timestamp overflow");
      const id = prefix + encode(logicalTime, 7) + encode(counter, 2) + alias;
      counter = (counter + 1) & 0xfff;
      usedAtTime++;
      return id;
    },
  };
}
