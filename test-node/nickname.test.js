const assert = require("node:assert/strict");
const test = require("node:test");
const { normalizeNickname } = require("../client-data/js/nickname.js");

test("nicknames are one script of visible lowercase or uncased letters", () => {
  for (const name of ["a".repeat(12), "éloïse", "ελενη", "さくら", "שרה"]) {
    assert.equal(normalizeNickname(name), name);
  }
  assert.equal(normalizeNickname("e\u0301loïse"), "éloïse");
  assert.equal(normalizeNickname(""), null);
  assert.equal(normalizeNickname(null), null);
  for (const name of [
    "Fern",
    "fern1",
    "f ern",
    "fern-",
    "fern\n",
    "a".repeat(13),
    "fеrn",
    "a\u200Db",
    "a\u202Eb",
    "a\u0301\u0301",
    "🐱",
    "\u3164",
    {},
  ]) {
    assert.equal(normalizeNickname(name), undefined, JSON.stringify(name));
  }
});
