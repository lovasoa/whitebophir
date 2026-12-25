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

test("creator IDs encode fixed-width timestamps, counters and aliases", () => {
  const generator = createCreatorIdGenerator(0xffffff);
  const first = generator.generate("l", 1, "ABCDEFGH");
  assert.equal(first, "lAAAAAAAB____ABCDEFGH");
  assert.deepEqual(decodeCreatorId(first), {
    prefix: "l",
    timestamp: 1,
    alias: "ABCDEFGH",
  });
  assert.equal(generator.generate("l", 1, "ABCDEFGH"), "lAAAAAAABAAAAABCDEFGH");
  assert.equal(decodeCreatorId(`${first}!`), null);
  assert.equal(decodeCreatorId(first.replace("_", "+")), null);
  assert.equal(decodeCreatorId("legacy"), null);
  const ids = new Set(
    Array.from({ length: 10000 }, () => generator.generate("r", 1, "ABCDEFGH")),
  );
  assert.equal(ids.size, 10000);
});

test("admission checks aliases, clock boundaries and every copy in a batch", () => {
  const now = 1700000000000;
  const generate = createCreatorIdGenerator(0);
  const id = (/** @type {string} */ prefix, time = now, alias = "ABCDEFGH") =>
    generate.generate(prefix, time, alias);
  const board = { itemsById: new Map([["old", { tool: "rectangle" }]]) };
  const create = (/** @type {string} */ itemId) => ({
    tool: TOOL_CODE_BY_ID.pencil,
    type: MutationType.CREATE,
    id: itemId,
  });
  const validate = (/** @type {any} */ message) =>
    validateCreatorIds(/** @type {any} */ (board), message, "ABCDEFGH", now);
  assert.equal(validate(create(id("l", now - 300000))), null);
  assert.equal(validate(create(id("l", now + 300000))), null);
  assert.equal(validate(create(id("l", now - 300001))), "creator_id_time");
  assert.equal(validate(create(id("l", now + 300001))), "creator_id_time");
  assert.equal(
    validate(create(id("l", now, "IJKLMNOP"))),
    "invalid_creator_id",
  );
  assert.equal(validate(create("legacy")), "invalid_creator_id");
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
