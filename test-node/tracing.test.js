const { createItemId } = require("./test_helpers.js");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const {
  context,
  logs,
  metrics,
  propagation,
  trace,
} = require("@opentelemetry/api");
const {
  ATTR_HTTP_RESPONSE_HEADER,
} = require("@opentelemetry/semantic-conventions");
const { InMemorySpanExporter } = require("@opentelemetry/sdk-trace");
const { MutationType } = require("../client-data/js/message_tool_metadata.js");
const {
  TOOL_BY_ID: { cursor: Cursor, rectangle: Rectangle },
} = require("../client-data/tools/manifest.js");

const {
  MESSAGE_VALIDATION_PATH,
  closeServer,
  SOCKET_POLICY_PATH,
  createConfig,
  createSocket,
  loadSockets,
  request,
  writeBoard,
} = require("./test_helpers.js");

const {
  createLogRecord,
  formatReadableLogRecord,
  shouldEmitLogAtLevel,
} = require("../server/observability/logging.mjs");

const ROOT = path.join(__dirname, "..");
const OBSERVABILITY_PATH = path.join(
  ROOT,
  "server",
  "observability",
  "index.mjs",
);
const SERVER_PATH = path.join(ROOT, "server", "server.mjs");
const BOARD_DATA_PATH = path.join(ROOT, "server", "board", "data.mjs");
const TEMPLATING_PATH = path.join(ROOT, "server", "http", "templating.mjs");
const CHECK_OUTPUT_DIRECTORY_PATH = path.join(
  ROOT,
  "server",
  "runtime",
  "check_output_directory.mjs",
);
const CLIENT_CONFIGURATION_PATH = path.join(
  ROOT,
  "server",
  "http",
  "client_configuration.mjs",
);
const HTTP_RESPONSE_CONTENT_ENCODING =
  ATTR_HTTP_RESPONSE_HEADER("content-encoding");
const JWTAUTH_PATH = path.join(ROOT, "server", "auth", "jwt.mjs");
const TRACING_MODULES_TO_CLEAR = [
  MESSAGE_VALIDATION_PATH,
  SOCKET_POLICY_PATH,
  SERVER_PATH,
  BOARD_DATA_PATH,
  TEMPLATING_PATH,
  CHECK_OUTPUT_DIRECTORY_PATH,
  CLIENT_CONFIGURATION_PATH,
  JWTAUTH_PATH,
];
/** @type {{shutdownObservability: () => Promise<void>} | null} */
let sharedObservability = null;
/** @type {InMemorySpanExporter | null} */
let sharedExporter = null;

/**
 * @param {string} modulePath
 * @returns {void}
 */
function clearModuleCache(modulePath) {
  const resolved = require.resolve(modulePath);
  delete require.cache[resolved];
}

/**
 * @returns {Promise<{createServerApp: (config: any, options?: any) => Promise<import("http").Server>}>}
 */
async function loadServer() {
  return require(SERVER_PATH);
}

/**
 * @returns {Promise<import("http").Server>}
 */
async function createTestServer() {
  const { createServerApp } = await loadServer();
  return createServerApp(createConfig(), {
    logStarted: false,
  });
}

/**
 * @returns {Promise<{historyDir: string, webroot: string}>}
 */
async function createServerDirs() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wbo-tracing-"));
  const historyDir = path.join(root, "history");
  const webroot = path.join(root, "webroot");
  await fs.mkdir(historyDir);
  await fs.mkdir(webroot);
  await fs.writeFile(path.join(webroot, "error.html"), "error-page", "utf8");
  await fs.writeFile(path.join(webroot, "board.html"), "board-page", "utf8");
  await fs.writeFile(path.join(webroot, "index.html"), "index-page", "utf8");
  await fs.writeFile(path.join(webroot, "manifest.json"), "{}", "utf8");
  await fs.writeFile(
    path.join(webroot, "script.js"),
    "console.log('x');",
    "utf8",
  );
  return { historyDir, webroot };
}

/**
 * @returns {InMemorySpanExporter}
 */
function prepareSharedExporter() {
  if (!sharedExporter) {
    sharedExporter = new InMemorySpanExporter();
  } else {
    sharedExporter.reset();
  }
  return sharedExporter;
}

/**
 * @param {{[key: string]: string | undefined}} settings
 * @returns {{[key: string]: string | undefined}}
 */
function applyTracingEnv(settings) {
  /** @type {{[key: string]: string | undefined}} */
  const previous = {};
  for (const key of Object.keys(settings)) {
    previous[key] = process.env[key];
    const value = settings[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

/**
 * @param {{[key: string]: string | undefined}} settings
 * @param {{[key: string]: string | undefined}} previous
 * @returns {void}
 */
function restoreTracingEnv(settings, previous) {
  for (const key of Object.keys(settings)) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
}

/**
 * @param {string[]} modulePaths
 * @returns {void}
 */
function clearModuleCaches(modulePaths) {
  for (const modulePath of modulePaths) {
    clearModuleCache(modulePath);
  }
}

/**
 * @returns {any}
 */
function getSharedObservability() {
  if (sharedObservability) return sharedObservability;
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  trace.disable();
  clearModuleCache(OBSERVABILITY_PATH);
  sharedObservability = require(OBSERVABILITY_PATH);
  return sharedObservability;
}

/**
 * @template T
 * @param {{[key: string]: string} | undefined} overrides
 * @param {(ctx: {exporter: InMemorySpanExporter, observability: any}) => Promise<T>} fn
 * @param {string[]=} extraModules
 * @returns {Promise<T>}
 */
async function withTracing(overrides, fn, extraModules) {
  const exporter = prepareSharedExporter();
  /** @type {{__WBO_TEST_TRACE_EXPORTER__?: InMemorySpanExporter}} */ (
    globalThis
  ).__WBO_TEST_TRACE_EXPORTER__ = exporter;
  const modulesToClear = TRACING_MODULES_TO_CLEAR.concat(extraModules || []);
  const settings = Object.assign(
    {
      OTEL_TRACES_SAMPLER: "always_on",
      WBO_SILENT: "true",
    },
    overrides || {},
  );
  const previous = applyTracingEnv(settings);
  try {
    clearModuleCaches(modulesToClear);
    return await fn({
      exporter,
      observability: getSharedObservability(),
    });
  } finally {
    restoreTracingEnv(settings, previous);
    clearModuleCaches(modulesToClear);
    delete (
      /** @type {{__WBO_TEST_TRACE_EXPORTER__?: InMemorySpanExporter}} */ (
        globalThis
      ).__WBO_TEST_TRACE_EXPORTER__
    );
  }
}

test.after(async function shutdownTracingObservability() {
  if (sharedObservability) {
    await sharedObservability.shutdownObservability();
    sharedObservability = null;
  }
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  trace.disable();
  sharedExporter = null;
  clearModuleCache(OBSERVABILITY_PATH);
});

/**
 * @param {InMemorySpanExporter} exporter
 * @param {string} name
 * @returns {any}
 */
function getSpanByName(exporter, name) {
  const span = exporter
    .getFinishedSpans()
    .find((candidate) => candidate.name === name);
  assert.ok(span, `expected span ${name}`);
  return span;
}

/**
 * @param {InMemorySpanExporter} exporter
 * @param {string[]} names
 * @returns {void}
 */
function assertSpans(exporter, names) {
  const exportedNames = exporter.getFinishedSpans().map((span) => span.name);
  const hasAllSpans = names.every((name) => exportedNames.includes(name));
  if (hasAllSpans) return;
  assert.fail(
    `expected spans: ${names.join(", ")}; got ${exportedNames.join(", ")}`,
  );
}

/**
 * @param {{[event: string]: ((...args: any[]) => any) | undefined}} handlers
 * @param {string} eventName
 * @returns {(...args: any[]) => any}
 */
function getRequiredHandler(handlers, eventName) {
  const handler = handlers[eventName];
  assert.equal(typeof handler, "function");
  return /** @type {(...args: any[]) => any} */ (handler);
}

test("OTLP HTTP export delivers traces, logs and metrics", async (t) => {
  /** @type {Map<string, any[]>} */
  const received = new Map();
  const collector = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const route = req.url || "";
      const payloads = received.get(route) || [];
      payloads.push(JSON.parse(body));
      received.set(route, payloads);
      res.setHeader("Content-Type", "application/json");
      res.end("{}");
    });
  });
  await new Promise((resolve) =>
    collector.listen(0, "127.0.0.1", () => resolve(undefined)),
  );
  t.after(
    () => new Promise((resolve) => collector.close(() => resolve(undefined))),
  );
  const address = collector.address();
  assert.ok(address && typeof address === "object");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_")),
  );
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { logger, metrics, tracing, shutdownObservability } from "./server/observability/index.mjs";
    const span = tracing.startSpan("export-smoke");
    logger.info("export.log", { msg: "export smoke" });
    metrics.setLoadedBoards(3);
    span.end();
    tracing.startSpan("export-smoke-second").end();
    await shutdownObservability();
  `,
    ],
    {
      cwd: path.join(__dirname, ".."),
      env: {
        ...env,
        WBO_SILENT: "true",
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}`,
        OTEL_TRACES_SAMPLER: "always_on",
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: "1",
        OTEL_BSP_MAX_QUEUE_SIZE: "2",
      },
      timeout: 10_000,
    },
  );
  /** @type {any[]} */
  const spans = [];
  for (const payload of received.get("/v1/traces") || []) {
    for (const resource of payload.resourceSpans) {
      for (const scope of resource.scopeSpans) spans.push(...scope.spans);
    }
  }
  assert.ok(spans.some((span) => span.name === "export-smoke"));
  assert.equal(received.get("/v1/traces")?.length, 2);
  /** @type {any[]} */
  const records = [];
  for (const payload of received.get("/v1/logs") || []) {
    for (const resource of payload.resourceLogs) {
      for (const scope of resource.scopeLogs) records.push(...scope.logRecords);
    }
  }
  assert.ok(
    records.some((record) => record.body?.stringValue === "export smoke"),
  );
  /** @type {any[]} */
  const exportedMetrics = [];
  for (const payload of received.get("/v1/metrics") || []) {
    for (const resource of payload.resourceMetrics) {
      for (const scope of resource.scopeMetrics)
        exportedMetrics.push(...scope.metrics);
    }
  }
  const boards = exportedMetrics.find(
    (metric) => metric.name === "wbo.board.loaded",
  );
  assert.ok(boards);
  /** @type {{asInt?: number, asDouble?: number}[]} */
  const points = boards.gauge.dataPoints;
  assert.ok(points.some((point) => point.asInt === 3 || point.asDouble === 3));
});

test("preview requests continue traceparent and create a child render span", async () => {
  const dirs = await createServerDirs();
  await withTracing(
    {
      HOST: "127.0.0.1",
      PORT: "0",
      AUTH_SECRET_KEY: "",
      WBO_HISTORY_DIR: dirs.historyDir,
      WBO_WEBROOT: dirs.webroot,
    },
    async ({ exporter, observability }) => {
      const app = await createTestServer();
      try {
        const response = await request(app, "/preview/missing-board", {
          traceparent:
            "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "spoofed.example:443",
          forwarded: "for=203.0.113.1;proto=https;host=spoofed.example:443",
        });
        await observability.tracing.flush();
        assertSpans(exporter, ["GET /preview/{board}", "preview.render"]);

        const requestSpan = getSpanByName(exporter, "GET /preview/{board}");
        const renderSpan = getSpanByName(exporter, "preview.render");

        assert.equal(response.statusCode, 404);
        assert.equal(requestSpan.attributes.board, "missing-board");
        assert.equal(requestSpan.attributes["http.route"], "/preview/{board}");
        assert.equal(requestSpan.attributes["http.response.status_code"], 404);
        assert.equal(requestSpan.attributes["url.scheme"], "http");
        assert.equal(requestSpan.attributes["server.address"], "127.0.0.1");
        assert.equal(renderSpan.attributes["wbo.board.result"], "not_found");
        const address = app.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected test server to listen on a TCP port");
        }
        assert.equal(requestSpan.attributes["server.port"], address.port);
        assert.equal(requestSpan.attributes["url.path"], undefined);
        assert.equal(
          requestSpan.parentSpanContext.traceId,
          "0123456789abcdef0123456789abcdef",
        );
        assert.equal(requestSpan.parentSpanContext.spanId, "0123456789abcdef");
        assert.equal(
          renderSpan.parentSpanContext.spanId,
          requestSpan.spanContext().spanId,
        );
      } finally {
        await closeServer(app);
      }
    },
    [
      SERVER_PATH,
      TEMPLATING_PATH,
      CHECK_OUTPUT_DIRECTORY_PATH,
      CLIENT_CONFIGURATION_PATH,
      JWTAUTH_PATH,
    ],
  );
});

test("static asset requests do not create spans", async () => {
  const dirs = await createServerDirs();
  await withTracing(
    {
      HOST: "127.0.0.1",
      PORT: "0",
      AUTH_SECRET_KEY: "",
      WBO_HISTORY_DIR: dirs.historyDir,
      WBO_WEBROOT: dirs.webroot,
    },
    async ({ exporter, observability }) => {
      const app = await createTestServer();
      try {
        const response = await request(app, "/script.js");
        await observability.tracing.flush();
        assert.equal(response.statusCode, 200);
        assert.equal(exporter.getFinishedSpans().length, 0);
      } finally {
        await closeServer(app);
      }
    },
    [
      SERVER_PATH,
      TEMPLATING_PATH,
      CHECK_OUTPUT_DIRECTORY_PATH,
      CLIENT_CONFIGURATION_PATH,
      JWTAUTH_PATH,
    ],
  );
});

test("connection replay and broadcast spans retain the board alongside operation results", async () => {
  const historyDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "wbo-trace-socket-"),
  );
  await writeBoard(historyDir, "trace-board", {});

  await withTracing(
    {
      WBO_IP_SOURCE: "remoteAddress",
      WBO_HISTORY_DIR: historyDir,
    },
    async ({ exporter, observability }) => {
      const sockets = await loadSockets();
      const created = createSocket({
        id: "socket-trace",
        remoteAddress: "203.0.113.10",
        headers: {
          cookie: "wbo-user-secret-v1=abababababababababababababababab",
        },
        query: {
          board: "trace-board",
          tool: "hand",
          color: "#111111",
          size: "6",
        },
      });

      sockets.__test.resetRateLimitMaps();
      await sockets.__test.handleSocketConnection(
        created.socket,
        sockets.__config,
      );
      await observability.tracing.flush();
      assertSpans(exporter, [
        "socket.connection_replay",
        "socket.connect_board",
        "board.load",
        "board.load_read",
      ]);

      const replaySpan = getSpanByName(exporter, "socket.connection_replay");
      const connectSpan = getSpanByName(exporter, "socket.connect_board");
      const loadSpan = getSpanByName(exporter, "board.load");
      const loadReadSpan = getSpanByName(exporter, "board.load_read");

      assert.equal(replaySpan.attributes.board, "trace-board");
      assert.equal(
        replaySpan.attributes["wbo.socket.connection_replay.outcome"],
        "empty",
      );
      assert.equal(connectSpan.attributes.board, "trace-board");
      assert.equal(typeof connectSpan.attributes["user.name"], "string");
      assert.equal(
        loadSpan.parentSpanContext.spanId,
        replaySpan.spanContext().spanId,
      );
      assert.equal(
        loadReadSpan.parentSpanContext.spanId,
        loadSpan.spanContext().spanId,
      );
      assert.equal(loadReadSpan.attributes["wbo.board.result"], "success");

      await getRequiredHandler(
        created.handlers,
        "broadcast",
      )({
        tool: Rectangle.id,
        type: MutationType.CREATE,
        id: createItemId(created),
        color: "#123456",
        size: 10,
        x: 0,
        y: 0,
        x2: 20,
        y2: 20,
      });
      await observability.tracing.flush();
      const write = getSpanByName(exporter, "socket.broadcast_write");
      assert.equal(write.attributes.board, "trace-board");
      assert.equal(write.attributes["wbo.board.result"], "success");
    },
  );
});

test("active traces correlate log records and board.save spans", async () => {
  const historyDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "wbo-trace-save-"),
  );

  await withTracing(
    {
      WBO_HISTORY_DIR: historyDir,
    },
    async ({ exporter, observability }) => {
      const { BoardData } = require(BOARD_DATA_PATH);

      const record = await observability.tracing.withActiveSpan(
        "socket.broadcast_write",
        {
          kind: observability.tracing.SpanKind.INTERNAL,
          attributes: {
            board: "trace-save",
          },
        },
        async function traceSave() {
          const correlated = createLogRecord("info", "board.saved", {
            board: "trace-save",
          });
          const config = createConfig({ HISTORY_DIR: historyDir });
          const board = new BoardData("trace-save", config);
          board.board = {
            "shape-1": {
              id: "shape-1",
              tool: "text",
              x: 1,
              y: 2,
              txt: "hi",
              size: 12,
              color: "#000000",
              time: 1,
            },
          };
          await board.save();
          return correlated;
        },
      );
      await observability.tracing.flush();
      assertSpans(exporter, [
        "socket.broadcast_write",
        "board.save",
        "board.save_write",
      ]);

      const rootSpan = getSpanByName(exporter, "socket.broadcast_write");
      const saveSpan = getSpanByName(exporter, "board.save");
      const saveWriteSpan = getSpanByName(exporter, "board.save_write");
      const savedBoard = await fs.readFile(
        path.join(historyDir, "board-trace-save.svg"),
      );
      const spanContext = trace.getSpanContext(record.context);

      assert.ok(spanContext);
      assert.equal(spanContext.traceId, rootSpan.spanContext().traceId);
      assert.equal(spanContext.spanId, rootSpan.spanContext().spanId);
      assert.equal(record.attributes.trace_id, undefined);
      assert.equal(record.attributes.span_id, undefined);
      assert.equal(saveSpan.attributes["file.size"], savedBoard.length);
      assert.equal(
        saveSpan.parentSpanContext.spanId,
        rootSpan.spanContext().spanId,
      );
      assert.equal(
        saveWriteSpan.parentSpanContext.spanId,
        saveSpan.spanContext().spanId,
      );
      assert.equal(saveWriteSpan.attributes["wbo.board.result"], "success");
    },
    [BOARD_DATA_PATH],
  );
});

test("recording-only and expensive spans avoid accidental roots", async () => {
  await withTracing({}, async ({ exporter, observability }) => {
    await observability.tracing.withRecordingActiveSpan(
      "child.work",
      undefined,
      /**
       * @param {import("@opentelemetry/api").Span | undefined} span
       */
      async (span) => {
        assert.equal(span, undefined);
      },
    );
    assert.equal(exporter.getFinishedSpans().length, 0);

    await observability.tracing.withExpensiveActiveSpan(
      "small.work",
      {
        traceRoot: false,
      },
      async () => {},
    );
    assert.equal(exporter.getFinishedSpans().length, 0);

    await observability.tracing.withExpensiveActiveSpan(
      "large.work",
      {
        traceRoot: true,
      },
      async () => {},
    );
    await observability.tracing.flush();
    assertSpans(exporter, ["large.work"]);
  });
});

test("board page traces document state and SVG stream setup", async () => {
  const dirs = await createServerDirs();
  await fs.copyFile(
    path.join(ROOT, "client-data", "board.html"),
    path.join(dirs.webroot, "board.html"),
  );
  await withTracing(
    {
      HOST: "127.0.0.1",
      PORT: "0",
      AUTH_SECRET_KEY: "",
      WBO_HISTORY_DIR: dirs.historyDir,
      WBO_WEBROOT: dirs.webroot,
    },
    async ({ exporter, observability }) => {
      const { BoardData } = require(BOARD_DATA_PATH);
      const config = createConfig({ HISTORY_DIR: dirs.historyDir });
      const board = new BoardData("trace-page", config);
      board.board = {
        "shape-1": {
          id: "shape-1",
          tool: "text",
          x: 1,
          y: 2,
          txt: "hi",
          size: 12,
          color: "#000000",
          time: 1,
        },
      };
      await board.save();
      exporter.reset();

      const { createServerApp } = await loadServer();
      const app = await createServerApp(
        createConfig({
          HOST: "127.0.0.1",
          PORT: 0,
          AUTH_SECRET_KEY: "",
          HISTORY_DIR: dirs.historyDir,
          WEBROOT: dirs.webroot,
        }),
        {
          logStarted: false,
        },
      );
      try {
        const response = await request(app, "/boards/trace-page");
        await observability.tracing.flush();
        assertSpans(exporter, [
          "GET /boards/{board}",
          "board.document_state_read",
          "board.baseline_stream_open",
        ]);

        const requestSpan = getSpanByName(exporter, "GET /boards/{board}");
        const stateSpan = getSpanByName(exporter, "board.document_state_read");
        const streamSpan = getSpanByName(
          exporter,
          "board.baseline_stream_open",
        );

        assert.equal(response.statusCode, 200);
        assert.equal(
          requestSpan.attributes[HTTP_RESPONSE_CONTENT_ENCODING],
          "identity",
        );
        assert.equal(stateSpan.attributes.board, "trace-page");
        assert.equal(stateSpan.attributes["wbo.board.load_source"], "svg");
        assert.equal(streamSpan.attributes["wbo.board.load_source"], "svg");
        assert.equal(
          stateSpan.parentSpanContext.spanId,
          requestSpan.spanContext().spanId,
        );
        assert.equal(
          streamSpan.parentSpanContext.spanId,
          requestSpan.spanContext().spanId,
        );
      } finally {
        await closeServer(app);
      }
    },
    [BOARD_DATA_PATH],
  );
});

test("large standalone board loads create their own root span", async () => {
  const historyDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "wbo-trace-standalone-load-"),
  );
  /** @type {{[id: string]: any}} */
  const storedBoard = {};
  for (let index = 0; index < 512; index++) {
    storedBoard[`shape-${index}`] = {
      id: `shape-${index}`,
      tool: "text",
      x: index,
      y: index,
      txt: "x".repeat(4096),
      size: 12,
      color: "#000000",
      time: index,
    };
  }
  await writeBoard(historyDir, "standalone-load", storedBoard);

  await withTracing(
    {
      WBO_HISTORY_DIR: historyDir,
    },
    async ({ exporter, observability }) => {
      const { BoardData } = require(BOARD_DATA_PATH);
      const config = createConfig({ HISTORY_DIR: historyDir });
      const board = await BoardData.load("standalone-load", config);

      clearTimeout(board.saveTimeoutId);
      await observability.tracing.flush();
      assertSpans(exporter, ["board.load"]);

      const loadSpan = getSpanByName(exporter, "board.load");
      assert.equal(loadSpan.parentSpanContext, undefined);
      assert.equal(loadSpan.attributes.board, "standalone-load");
      assert.ok(loadSpan.attributes["file.size"] > 1024 * 1024);
    },
    [BOARD_DATA_PATH],
  );
});

test("formatReadableLogRecord only renders sampled span ids", () => {
  const sampledLine = formatReadableLogRecord({
    hrTime: [0, 0],
    severityText: "INFO",
    severityNumber: 9,
    body: "sampled",
    eventName: "sampled.log",
    attributes: {},
    spanContext: {
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      traceFlags: 1,
    },
  });
  const unsampledLine = formatReadableLogRecord({
    hrTime: [0, 0],
    severityText: "INFO",
    severityNumber: 9,
    body: "unsampled",
    eventName: "unsampled.log",
    attributes: {},
    spanContext: {
      traceId: "fedcba9876543210fedcba9876543210",
      spanId: "fedcba9876543210",
      traceFlags: 0,
    },
  });

  assert.match(sampledLine, /trace_id=0123456789abcdef0123456789abcdef/);
  assert.match(sampledLine, /span_id=0123456789abcdef/);
  assert.doesNotMatch(unsampledLine, /trace_id=/);
  assert.doesNotMatch(unsampledLine, /span_id=/);
});

test("LOG_LEVEL filters lower-severity logs", async () => {
  assert.equal(shouldEmitLogAtLevel("debug", "warn"), false);
  assert.equal(shouldEmitLogAtLevel("info", "warn"), false);
  assert.equal(shouldEmitLogAtLevel("warn", "warn"), true);
  assert.equal(shouldEmitLogAtLevel("error", "warn"), true);
});

test("successful and invalid cursor broadcasts stay untraced without a parent span", async () => {
  const historyDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "wbo-trace-cursor-"),
  );

  await withTracing(
    {
      WBO_IP_SOURCE: "remoteAddress",
      WBO_HISTORY_DIR: historyDir,
    },
    async ({ exporter, observability }) => {
      const sockets = await loadSockets();
      const created = createSocket({
        id: "socket-cursor",
        remoteAddress: "203.0.113.12",
        query: { board: "anonymous" },
      });

      sockets.__test.resetRateLimitMaps();
      await sockets.__test.handleSocketConnection(
        created.socket,
        sockets.__config,
      );
      await observability.tracing.flush();

      await getRequiredHandler(
        created.handlers,
        "broadcast",
      )({
        tool: Cursor.id,
        type: MutationType.UPDATE,
        x: 10,
        y: 20,
        color: "#123456",
        size: 2,
      });
      await observability.tracing.flush();
      assert.equal(
        exporter
          .getFinishedSpans()
          .some((span) => span.name === "socket.broadcast_write"),
        false,
      );
      const spanCountBeforeInvalidMessage = exporter.getFinishedSpans().length;

      await getRequiredHandler(
        created.handlers,
        "broadcast",
      )({
        tool: Cursor.id,
        type: MutationType.UPDATE,
        x: 10,
        y: 20,
      });
      await observability.tracing.flush();
      assert.equal(
        exporter.getFinishedSpans().length,
        spanCountBeforeInvalidMessage,
      );
    },
  );
});
