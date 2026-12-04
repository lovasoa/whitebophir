const assert = require("node:assert/strict");
const test = require("node:test");

const CONTRACTS_PATH = "../client-data/tools/contracts.js";
const MANIFEST_PATH = "../client-data/tools/manifest.js";

test("wire tool codes match the documented protocol", async () => {
  const { TOOL_CODE_BY_ID } = await import(MANIFEST_PATH);
  assert.deepEqual(TOOL_CODE_BY_ID, {
    pencil: 1,
    "straight-line": 2,
    rectangle: 3,
    ellipse: 4,
    text: 5,
    eraser: 6,
    hand: 7,
    grid: 8,
    download: 9,
    zoom: 10,
    clear: 11,
    cursor: 12,
  });
});

test("mutation type codes match the documented protocol", async () => {
  const { MutationType } = await import("../client-data/js/mutation_type.js");
  assert.deepEqual(
    {
      CREATE: MutationType.CREATE,
      UPDATE: MutationType.UPDATE,
      DELETE: MutationType.DELETE,
      APPEND: MutationType.APPEND,
      BATCH: MutationType.BATCH,
      CLEAR: MutationType.CLEAR,
      COPY: MutationType.COPY,
    },
    {
      CREATE: 1,
      UPDATE: 2,
      DELETE: 3,
      APPEND: 4,
      BATCH: 5,
      CLEAR: 6,
      COPY: 7,
    },
  );
});

test("code-to-tool maps round trip through the explicit maps", async () => {
  const { TOOL_CODE_BY_ID, TOOL_ID_BY_CODE } = await import(MANIFEST_PATH);
  for (const [toolId, code] of Object.entries(TOOL_CODE_BY_ID)) {
    assert.equal(TOOL_ID_BY_CODE[code], toolId, `code ${code} -> ${toolId}`);
  }
  for (const [code, toolId] of Object.entries(TOOL_ID_BY_CODE)) {
    assert.equal(
      TOOL_CODE_BY_ID[toolId],
      Number(code),
      `${toolId} -> code ${code}`,
    );
  }
});

test("every persisted tool has one SVG codec by ID and by tag", async () => {
  const { STORAGE_CODEC_BY_ID, STORAGE_CODEC_BY_TAG } = await import(
    CONTRACTS_PATH
  );
  const { TOOL_MANIFEST } = await import("../client-data/tools/manifest.js");
  const storedTools = TOOL_MANIFEST.filter((tool) => tool.storedTagName);
  assert.equal(STORAGE_CODEC_BY_ID.size, storedTools.length);
  assert.equal(STORAGE_CODEC_BY_TAG.size, storedTools.length);
  for (const { toolId, storedTagName } of storedTools) {
    const codec = STORAGE_CODEC_BY_ID.get(toolId);
    assert.ok(codec, `missing codec for ${toolId}`);
    assert.equal(STORAGE_CODEC_BY_TAG.get(storedTagName), codec);
  }
});

test("lazy browser modules expose behavior while the manifest owns metadata", async () => {
  const { TOOL_BY_ID } = await import(MANIFEST_PATH);
  for (const [toolId, manifest] of Object.entries(TOOL_BY_ID)) {
    if (!manifest) continue;
    const runtime = await import(`../client-data/tools/${toolId}/index.js`);
    assert.equal(typeof runtime.boot, "function", toolId);
    assert.equal(typeof runtime.draw, "function", toolId);
    for (const key of [...Object.keys(manifest), "contract", "secondary"]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(runtime, key),
        false,
        `${toolId} duplicates ${key}`,
      );
    }
  }
});
