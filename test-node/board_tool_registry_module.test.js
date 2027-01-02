const assert = require("node:assert/strict");
const test = require("node:test");

test("tool registries retain their own board configuration and viewport", async () => {
  const { ToolRegistryModule } = await import(
    "../client-data/js/board_tool_registry_module.js"
  );
  /** @param {number} scale @param {string[]} blockedTools */
  function runtime(scale, blockedTools) {
    return /** @type {import("../types/app-runtime").AppToolsState} */ (
      /** @type {unknown} */ ({
        config: { serverConfig: { BLOCKED_TOOLS: blockedTools } },
        viewportState: { scale },
      })
    );
  }
  const first = new ToolRegistryModule(
    () => runtime(1, ["pencil"]),
    () => {},
  );
  const second = new ToolRegistryModule(
    () => runtime(0, []),
    () => {},
  );
  const pencil = /** @type {import("../types/app-runtime").MountedAppTool} */ (
    /** @type {unknown} */ ({ name: "pencil" })
  );
  assert.equal(first.isBlocked(pencil), true);
  assert.equal(second.isBlocked(pencil), false);
  assert.equal(first.shouldDisableTool("pencil"), false);
  assert.equal(second.shouldDisableTool("pencil"), true);
});

test("tool runtime keeps live interaction and access state", async () => {
  const { createToolRuntimeModules } = await import(
    "../client-data/js/board_tool_registry_module.js"
  );
  const { InteractionModule } = await import(
    "../client-data/js/board_full_runtime_modules.js"
  );
  const interaction = new InteractionModule();
  let canEdit = false;
  const tools =
    /** @type {import("../types/app-runtime").MountedAppToolsState} */ (
      /** @type {unknown} */ ({
        viewportState: { controller: {} },
        toolRegistry: { drawing: {} },
        interaction,
        access: {
          get canEdit() {
            return canEdit;
          },
        },
      })
    );
  const runtime = createToolRuntimeModules(tools);
  runtime.interaction.suppressOwnCursor("pencil");
  interaction.releaseOwner("pencil");
  assert.equal(runtime.interaction.isOwnCursorSuppressed(), false);
  assert.equal(runtime.permissions.canEdit, false);
  canEdit = true;
  assert.equal(runtime.permissions.canEdit, true);
});

test("bootInitialTools respects pending, URL, server default, and hand fallback", async () => {
  const { ToolRegistryModule } = await import(
    "../client-data/js/board_tool_registry_module.js"
  );
  const { DEFAULT_TOOL_IDS } = await import("../client-data/tools/manifest.js");

  assert.equal(DEFAULT_TOOL_IDS.includes("hand"), true);
  assert.equal(DEFAULT_TOOL_IDS.includes("pencil"), true);
  assert.equal(DEFAULT_TOOL_IDS.includes("clear"), false);
  assert.equal(DEFAULT_TOOL_IDS.includes("download"), false);
  assert.equal(DEFAULT_TOOL_IDS.includes("grid"), false);
  assert.equal(DEFAULT_TOOL_IDS.includes("cursor"), false);

  /**
   * @param {{defaultTool?: string, blockedTools?: string[], pendingToolName?: string, requestedToolName?: string}} opts
   */
  async function bootWith(opts) {
    /** @type {string[]} */
    const activated = [];
    /** @type {string[]} */
    const changed = [];
    const registry = new ToolRegistryModule(
      () =>
        /** @type {import("../types/app-runtime").AppToolsState} */ (
          /** @type {unknown} */ ({
            config: {
              serverConfig: {
                BLOCKED_TOOLS: opts.blockedTools || [],
                DEFAULT_TOOL: opts.defaultTool,
              },
            },
            viewportState: { scale: 1 },
          })
        ),
      () => {},
    );
    registry.getRenderedToolNames = () => ["hand", "pencil", "rectangle"];
    registry.shouldDisplayTool = (name) =>
      !(opts.blockedTools || []).includes(name);
    registry.canInteractWithTool = (name) =>
      !(opts.blockedTools || []).includes(name);
    registry.bootTool = async (name) => {
      const tool =
        /** @type {import("../types/app-runtime").MountedAppTool} */ (
          /** @type {unknown} */ ({ name })
        );
      registry.mounted[name] = tool;
      return tool;
    };
    registry.change = (name) => {
      changed.push(name);
      registry.current = registry.mounted[name] || null;
      return true;
    };
    registry.activateTool = async (name) => {
      activated.push(name);
      if (!registry.shouldDisplayTool(name)) return false;
      await registry.bootTool(name);
      registry.change(name);
      return true;
    };

    await registry.bootInitialTools({
      criticalToolNames: ["hand"],
      pendingToolName: opts.pendingToolName || "",
      requestedToolName: opts.requestedToolName || "",
    });
    return { activated, changed, current: registry.current?.name || null };
  }

  assert.equal((await bootWith({})).current, "hand");
  assert.equal((await bootWith({ defaultTool: "pencil" })).current, "pencil");
  assert.equal((await bootWith({ defaultTool: "PENCIL" })).current, "pencil");
  assert.equal(
    (await bootWith({ defaultTool: "pencil", requestedToolName: "rectangle" }))
      .current,
    "rectangle",
  );
  assert.equal(
    (
      await bootWith({
        defaultTool: "pencil",
        requestedToolName: "rectangle",
        pendingToolName: "hand",
      })
    ).current,
    "hand",
  );
  // Invalid or one-touch URL values fall back to server default, then hand.
  assert.equal(
    (await bootWith({ defaultTool: "pencil", requestedToolName: "clear" }))
      .current,
    "pencil",
  );
  assert.equal(
    (await bootWith({ requestedToolName: "nonexistent" })).current,
    "hand",
  );
  // Blocked preferred tool falls back to hand.
  assert.equal(
    (
      await bootWith({
        requestedToolName: "pencil",
        blockedTools: ["pencil"],
      })
    ).current,
    "hand",
  );
});

test("WBO_DEFAULT_TOOL validates at startup and forwards to client config", async () => {
  const { execFileSync } = require("node:child_process");
  const { createClientConfiguration } = await import(
    "../server/http/client_configuration.mjs"
  );

  const valid = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import { DEFAULT_TOOL } from "./server/configuration.mjs"; console.log(DEFAULT_TOOL);',
    ],
    {
      env: { ...process.env, WBO_DEFAULT_TOOL: "PENCIL" },
      encoding: "utf8",
    },
  ).trim();
  assert.equal(valid, "pencil");

  const defaulted = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import { DEFAULT_TOOL } from "./server/configuration.mjs"; console.log(DEFAULT_TOOL);',
    ],
    {
      env: { ...process.env, WBO_DEFAULT_TOOL: "" },
      encoding: "utf8",
    },
  ).trim();
  assert.equal(defaulted, "hand");

  assert.throws(() => {
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", 'import "./server/configuration.mjs";'],
      {
        env: { ...process.env, WBO_DEFAULT_TOOL: "clear" },
        stdio: "pipe",
      },
    );
  }, /Invalid WBO_DEFAULT_TOOL/);

  const clientConfig = createClientConfiguration(
    /** @type {import("../server/http/client_configuration.mjs").ClientConfigurationSource} */ (
      /** @type {unknown} */ ({
        MAX_BOARD_SIZE: 1000,
        MAX_CHILDREN: 100,
        BLOCKED_TOOLS: [],
        DEFAULT_TOOL: "pencil",
        BLOCKED_SELECTION_BUTTONS: [],
        AUTO_FINGER_WHITEOUT: true,
        TURNSTILE_SITE_KEY: undefined,
        TURNSTILE_VALIDATION_WINDOW_MS: 60000,
      })
    ),
  );
  assert.equal(clientConfig.DEFAULT_TOOL, "pencil");
});
