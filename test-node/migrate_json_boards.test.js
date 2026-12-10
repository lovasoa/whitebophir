const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const {
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");

test("migration preserves legacy URLs and gives collisions usable names", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "wbo-migrate-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, "wbo-backup-legacy-json");
  const first = "board-Team%20Caf%C3%A9.json";
  const second = "board-Team--Caf%C3%A9.json";
  const third = "board-team-café-3.json";
  const existing = "board-team-café-2.svg.bak";
  const toArchive = [first, second];
  const drawings = /** @type {const} */ ([
    [first, "first drawing"],
    [second, "second drawing"],
    [third, "third drawing"],
  ]);
  for (const [file, txt] of drawings) {
    const board = { label: { tool: "Text", txt, x: 10, y: 20, size: 12 } };
    await writeFile(join(directory, file), JSON.stringify(board));
  }
  await writeFile(join(directory, existing), "existing recovery file");

  const migrate = () =>
    spawnSync(
      process.execPath,
      ["scripts/migrate-json-boards.mjs", directory],
      {
        encoding: "utf8",
      },
    );
  const run = migrate();
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /Board name collision .*\/boards\/team-caf%C3%A9-4/);
  assert.match(
    await readFile(join(directory, "board-team-café.svg"), "utf8"),
    /first drawing/,
  );
  assert.match(
    await readFile(join(directory, "board-team-café-4.svg"), "utf8"),
    /second drawing/,
  );
  assert.match(
    await readFile(join(directory, "board-team-café-3.svg"), "utf8"),
    /third drawing/,
  );
  assert.equal(
    await readFile(join(directory, existing), "utf8"),
    "existing recovery file",
  );
  assert.deepEqual((await readdir(archive)).sort(), toArchive);

  // Simulate an interruption after publishing and before removing the source.
  await writeFile(
    join(directory, second),
    await readFile(join(archive, second)),
  );
  await rm(join(archive, second));
  const before = (await readdir(directory)).filter((file) => file !== second);
  const retry = migrate();
  assert.ifError(retry.error);
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual((await readdir(directory)).sort(), before.sort());
  assert.deepEqual((await readdir(archive)).sort(), toArchive);
});
