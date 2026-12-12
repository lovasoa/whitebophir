export const MAX_NICKNAME_LENGTH = 12;

const scripts = [
  /^\p{Script=Latin}+$/u,
  /^\p{Script=Greek}+$/u,
  /^\p{Script=Cyrillic}+$/u,
  /^\p{Script=Armenian}+$/u,
  /^\p{Script=Georgian}+$/u,
  /^\p{Script=Hebrew}+$/u,
  /^\p{Script=Arabic}+$/u,
  /^\p{Script=Thai}+$/u,
  /^\p{Script=Myanmar}+$/u,
  /^\p{Script=Han}+$/u,
  /^\p{Script=Hiragana}+$/u,
  /^\p{Script=Katakana}+$/u,
  /^\p{Script=Hangul}+$/u,
];

/**
 * Empty input resets the nickname. Undefined indicates invalid input.
 * @param {unknown} value
 * @returns {string | null | undefined}
 */
export function normalizeNickname(value) {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > MAX_NICKNAME_LENGTH * 4)
    return undefined;
  const name = value.normalize("NFC");
  if (
    [...name].length > MAX_NICKNAME_LENGTH ||
    /[^\p{Ll}\p{Lo}]/u.test(name) ||
    /\p{Default_Ignorable_Code_Point}/u.test(name) ||
    !scripts.some((script) => script.test(name))
  ) {
    return undefined;
  }
  return name;
}
