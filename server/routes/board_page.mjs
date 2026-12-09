import { createHash } from "node:crypto";
import { requiresModerationCoverage } from "../auth/board_capabilities.mjs";
import { getUserSecretFromCookieHeader } from "../auth/user_secret_cookie.mjs";
import { getLoadedBoard } from "../board/registry.mjs";
import observability from "../observability/index.mjs";
import { readBoardDocumentState } from "../persistence/svg_board_store.mjs";
import {
  annotateBoardRequest,
  boardDocumentLocation,
  boardOperationTraceAttributes,
  boardPermissionsForRequest,
  boardPageETag,
  ensureBoardUserSecretCookie,
  matchesIfNoneMatch,
  openBoardBaselineStream,
  pinServedBoardBaseline,
  requireBoardDocumentNames,
  requireBoardQueryName,
  setBoardUserSecretCookie,
} from "./board_http_helpers.mjs";

const { tracing } = observability;

/** @import { HttpRouteContext } from "../../types/server-runtime.d.ts" */
/** @import { AppBoardState } from "../../types/app-runtime" */

/**
 * @typedef {{
 *   kind: "redirect",
 *   redirect: string,
 *   boardName: string,
 * }} BoardPageRedirectRequest
 */
/**
 * @typedef {{
 *   kind: "document",
 *   boardName: string,
 *   boardPermissions: ReturnType<typeof boardPermissionsForRequest>,
 * }} BoardPageDocumentRequest
 */
/** @typedef {BoardPageRedirectRequest | BoardPageDocumentRequest} BoardPageRequest */
/** @typedef {{etag?: string, varyCookie: boolean, boardState: AppBoardState}} BoardPageRenderOptions */

/**
 * @param {HttpRouteContext} ctx
 * @returns {void}
 */
function redirectBoardQuery(ctx) {
  const config = ctx.runtime.config;
  const boardName = requireBoardQueryName(ctx.url);
  annotateBoardRequest(ctx.observed, boardName);
  boardPermissionsForRequest(ctx, boardName).requireOpen();
  ctx.response.writeHead(301, {
    Location: boardDocumentLocation(config, boardName),
  });
  ctx.response.end();
}

/**
 * @param {HttpRouteContext} ctx
 * @returns {Promise<void>}
 */
async function serveBoardPage(ctx) {
  const pageRequest = resolveBoardPageRequest(ctx);
  if (pageRequest.kind === "redirect") {
    ctx.response.writeHead(301, { Location: pageRequest.redirect });
    ctx.response.end();
    return;
  }

  ensureBoardUserSecretCookie(
    ctx.request,
    ctx.response,
    ctx.publicUrl,
    ctx.runtime.config,
  );
  if (await serveLoadedBoardCacheHit(ctx, pageRequest)) return;

  const document = await readBoardDocumentForPage(ctx, pageRequest);
  ctx.observed.annotate({
    board_source: document.source,
    board_bytes: document.byteLength,
  });
  const seq = document.metadata.seq || 0;
  const boardState = pageRequest.boardPermissions.boardState({
    name: pageRequest.boardName,
    readonly: document.metadata.readonly,
  });
  const options = boardPageRenderOptions(
    ctx,
    pageRequest.boardName,
    seq,
    boardState,
  );
  if (respondWithBoardPageNotModified(ctx, pageRequest.boardName, seq, options))
    return;
  pinServedBoardBaseline(pageRequest.boardName, seq, ctx.runtime.config);
  await renderBoardDocument(ctx, pageRequest, document, options);
}

/**
 * Resolves canonical board identity and checks board-token access before any
 * board bytes are read.
 *
 * @param {HttpRouteContext} ctx
 * @returns {BoardPageRequest}
 */
function resolveBoardPageRequest(ctx) {
  const config = ctx.runtime.config;
  const { requestedBoardName, boardName } = requireBoardDocumentNames(
    ctx.params,
  );
  annotateBoardRequest(ctx.observed, boardName);
  if (requestedBoardName !== boardName) {
    return {
      kind: "redirect",
      redirect: boardDocumentLocation(config, boardName, ctx.url.search),
      boardName,
    };
  }
  const boardPermissions = boardPermissionsForRequest(ctx, boardName);
  boardPermissions.requireOpen();
  return {
    kind: "document",
    boardName,
    boardPermissions,
  };
}

/**
 * Returns 304 from an already-loaded board when its persisted seq satisfies
 * If-None-Match.
 *
 * @param {HttpRouteContext} ctx
 * @param {BoardPageDocumentRequest} pageRequest
 * @returns {Promise<boolean>}
 */
async function serveLoadedBoardCacheHit(ctx, pageRequest) {
  if (ctx.request.headers["if-none-match"] === undefined) return false;
  const loadedBoardPromise = getLoadedBoard(pageRequest.boardName);
  if (!loadedBoardPromise) return false;
  const loadedBoard = await loadedBoardPromise;
  const seq = loadedBoard.getPersistedSeq();
  return respondWithBoardPageNotModified(
    ctx,
    pageRequest.boardName,
    seq,
    boardPageRenderOptions(
      ctx,
      pageRequest.boardName,
      seq,
      pageRequest.boardPermissions.boardState(loadedBoard),
    ),
  );
}

/**
 * @param {HttpRouteContext} ctx
 * @param {BoardPageDocumentRequest} pageRequest
 * @returns {ReturnType<typeof readBoardDocumentState>}
 */
function readBoardDocumentForPage(ctx, pageRequest) {
  return tracing.withRecordingActiveSpan(
    "board.document_state_read",
    {
      attributes: boardOperationTraceAttributes(
        pageRequest.boardName,
        "document_state_read",
      ),
    },
    async function traceBoardDocumentStateRead(span) {
      const state = await readBoardDocumentState(pageRequest.boardName, {
        historyDir: ctx.runtime.config.HISTORY_DIR,
      });
      if (span) {
        tracing.setSpanAttributes(
          span,
          boardOperationTraceAttributes(
            pageRequest.boardName,
            "document_state_read",
            {
              "wbo.board.load_source": state.source,
              "file.size": state.byteLength,
              "wbo.board.seq": state.metadata.seq,
            },
          ),
        );
      }
      return state;
    },
  );
}

/**
 * @param {HttpRouteContext} ctx
 * @param {string} boardName
 * @param {number} seq
 * @param {AppBoardState} boardState
 * @returns {BoardPageRenderOptions}
 */
function boardPageRenderOptions(ctx, boardName, seq, boardState) {
  const { config, boardTemplate } = ctx.runtime;
  const moderated = requiresModerationCoverage(config, boardName);
  const options = {
    boardState,
    varyCookie: moderated || boardHtmlVariesByCookie(boardState),
  };
  // Timed access includes a relative expiry in the HTML itself.
  if (boardState.accessRefreshAfterMs !== undefined) return options;
  let revision = boardTemplate.cacheRevision;
  if (moderated) {
    // Both rank and moderator coverage can change without a new drawing sequence.
    revision = createHash("sha256")
      .update(revision)
      .update(JSON.stringify(boardState))
      .digest("hex")
      .slice(0, 16);
  }
  return { ...options, etag: boardPageETag(seq, revision) };
}

/**
 * @param {HttpRouteContext} ctx
 * @param {string} boardName
 * @param {number} seq
 * @param {BoardPageRenderOptions} options
 * @returns {boolean}
 */
function respondWithBoardPageNotModified(
  ctx,
  boardName,
  seq,
  { etag, varyCookie },
) {
  if (
    etag === undefined ||
    !matchesIfNoneMatch(ctx.request.headers["if-none-match"], etag)
  )
    return false;
  pinServedBoardBaseline(boardName, seq, ctx.runtime.config);
  ctx.response.writeHead(304, {
    "Cache-Control": ctx.runtime.boardTemplate.cacheControl(),
    ETag: etag,
    Vary: boardHtmlVaryHeader(ctx.url, varyCookie),
  });
  ctx.response.end();
  return true;
}

/**
 * @param {AppBoardState} boardState
 * @returns {boolean}
 */
function boardHtmlVariesByCookie(boardState) {
  return (
    boardState.accessRefreshAfterMs !== undefined ||
    boardState.readonly === true ||
    boardState.canEdit !== true ||
    boardState.canClear === true ||
    boardState.canWrite !== true
  );
}

/**
 * @param {URL} parsedUrl
 * @param {boolean} varyCookie
 * @returns {string}
 */
function boardHtmlVaryHeader(parsedUrl, varyCookie) {
  const vary = [];
  if (!parsedUrl.searchParams.get("lang")) vary.push("Accept-Language");
  if (varyCookie) vary.push("Cookie");
  vary.push("Accept-Encoding");
  return vary.join(", ");
}

/**
 * @param {HttpRouteContext} ctx
 * @param {BoardPageDocumentRequest} pageRequest
 * @param {Awaited<ReturnType<typeof readBoardDocumentState>>} document
 * @param {BoardPageRenderOptions} renderOptions
 * @returns {Promise<void>}
 */
async function renderBoardDocument(ctx, pageRequest, document, renderOptions) {
  if (document.inlineBoardSvg === null) {
    await streamStoredSvgBoardDocument(
      ctx,
      pageRequest,
      document,
      renderOptions,
    );
    return;
  }

  const { encoding } = ctx.runtime.boardTemplate.serve(
    ctx.request,
    ctx.response,
    renderOptions.boardState.canClear,
    {
      ...renderOptions,
      inlineBoardSvg: document.inlineBoardSvg,
    },
  );
  if (encoding !== undefined) {
    ctx.observed.annotate({ http_response_encoding: encoding });
  }
}

/**
 * Streams stored SVG through the board HTML shell; the SVG body is not
 * materialized in JS.
 *
 * @param {HttpRouteContext} ctx
 * @param {BoardPageDocumentRequest} pageRequest
 * @param {Awaited<ReturnType<typeof readBoardDocumentState>>} document
 * @param {BoardPageRenderOptions} renderOptions
 * @returns {Promise<void>}
 */
async function streamStoredSvgBoardDocument(
  ctx,
  pageRequest,
  document,
  renderOptions,
) {
  const svgStream = await openBoardBaselineStream(ctx, pageRequest.boardName, {
    "wbo.board.load_source": document.source,
    "file.size": document.byteLength,
    "wbo.board.seq": document.metadata.seq,
  });
  const { encoding } = ctx.runtime.boardTemplate.serveStream(
    ctx.request,
    ctx.response,
    svgStream,
    renderOptions.boardState.canClear,
    renderOptions,
  );
  if (encoding !== undefined) {
    ctx.observed.annotate({ http_response_encoding: encoding });
  }
}

/** @param {HttpRouteContext} ctx */
function renewBoardIdentity(ctx) {
  const { request, response, runtime } = ctx;
  response.setHeader("Cache-Control", "no-store");
  // A cross-origin form can't set this header; the route doesn't allow CORS.
  if (
    request.method !== "POST" ||
    request.headers["x-wbo-identity"] !== "renew"
  ) {
    response.writeHead(403).end();
    return;
  }
  const page = resolveBoardPageRequest(ctx);
  if (page.kind !== "document") {
    response.writeHead(404).end();
    return;
  }
  const secret = getUserSecretFromCookieHeader(request.headers.cookie);
  if (!secret) {
    // The HTML may have been served by a cache without an identity cookie.
    ensureBoardUserSecretCookie(
      request,
      response,
      ctx.publicUrl,
      runtime.config,
    );
    response.writeHead(201).end();
    return;
  }
  runtime.moderation.touchNickname(secret, Date.now());
  setBoardUserSecretCookie(
    request,
    response,
    ctx.publicUrl,
    runtime.config,
    secret,
  );
  response.writeHead(204).end();
}

export { redirectBoardQuery, renewBoardIdentity, serveBoardPage };
