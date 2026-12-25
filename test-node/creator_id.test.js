const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createCreatorIdGenerator,
  decodeCreatorId,
} = require("../client-data/js/creator_id.js");
const {
  validateCreatorIds,
} = require("../server/socket/creator_admission.mjs");
const { MutationType } = require("../client-data/js/mutation_type.js");
const { TOOL_CODE_BY_ID } = require("../client-data/tools/manifest.js");
const alias = "AAAAAAAAAAA";

test("creator IDs encode seven timestamp digits, two counter digits and eight fingerprint bytes", () => {
  const generator = createCreatorIdGenerator(4095);
  const first = generator.generate("l", 1, alias);
  assert.equal(first, "lAAAAAAB__AAAAAAAAAAA");
  assert.deepEqual(decodeCreatorId(first), {
    prefix: "l",
    timestamp: 1,
    alias,
  });
  assert.equal(generator.generate("l", 1, alias), "lAAAAAABAAAAAAAAAAAAA");
  assert.equal(decodeCreatorId(`${first}!`), null);
  assert.equal(decodeCreatorId(first.replace("_", "+")), null);
  assert.equal(decodeCreatorId(`${first.slice(0, -1)}B`), null);
  assert.equal(decodeCreatorId("lAAAAAAAB____ABCDEFGH"), null);
  const ids = new Set(
    Array.from({ length: 10000 }, () => generator.generate("r", 1, alias)),
  );
  assert.equal(ids.size, 10000);
  assert.equal(decodeCreatorId([...ids][4093] ?? "")?.timestamp, 1);
  assert.equal(decodeCreatorId([...ids][4094] ?? "")?.timestamp, 2);
});

test("logical time survives regression and resets after a large server correction", () => {
  const generator = createCreatorIdGenerator(9);
  const first = generator.generate("r", 1000000, alias);
  assert.equal(
    decodeCreatorId(generator.generate("r", 999000, alias))?.timestamp,
    1000000,
  );
  generator.resync(400000);
  const corrected = generator.generate("r", 400000, alias);
  assert.equal(decodeCreatorId(corrected)?.timestamp, 400000);
  assert.notEqual(first, corrected);
});

test("admission checks fingerprints, time boundaries, duplicates and every copy", () => {
  const now = 1700000000000;
  let seed = 0;
  const id = (/** @type {string} */ prefix, time = now, fingerprint = alias) =>
    createCreatorIdGenerator(seed++).generate(prefix, time, fingerprint);
  const board = { itemsById: new Map([["old", { tool: "rectangle" }]]) };
  const create = (/** @type {string} */ itemId) => ({
    tool: TOOL_CODE_BY_ID.pencil,
    type: MutationType.CREATE,
    id: itemId,
  });
  const validate = (/** @type {any} */ message) =>
    validateCreatorIds(/** @type {any} */ (board), message, alias, now);
  assert.equal(validate(create(id("l", now - 300000))), null);
  assert.equal(validate(create(id("l", now + 300000))), null);
  assert.equal(validate(create(id("l", now - 300001))), "creator_id_time");
  assert.equal(validate(create(id("l", now + 300001))), "creator_id_time");
  assert.equal(
    validate(create(id("l", now, "BBBBBBBBBBA"))),
    "invalid_creator_id",
  );
  assert.equal(validate(create("lAAAAAAAB____ABCDEFGH")), "invalid_creator_id");
  const duplicate = id("l");
  board.itemsById.set(duplicate, { tool: "pencil" });
  assert.equal(validate(create(duplicate)), "duplicate_creator_id");
  assert.equal(
    validate({
      tool: TOOL_CODE_BY_ID.hand,
      _children: [{ type: MutationType.COPY, id: "old", newid: id("r") }],
    }),
    null,
  );
  assert.equal(
    validate({
      tool: TOOL_CODE_BY_ID.hand,
      _children: [
        { type: MutationType.COPY, id: "old", newid: id("r") },
        { type: MutationType.COPY, id: "old", newid: id("l") },
      ],
    }),
    "invalid_creator_id",
  );
  assert.equal(
    validate({
      tool: TOOL_CODE_BY_ID.hand,
      _children: [{ type: MutationType.DELETE, id: "old" }],
    }),
    null,
  );
});
