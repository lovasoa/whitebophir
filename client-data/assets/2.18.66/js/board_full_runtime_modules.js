import { createCreatorIdGenerator } from "./creator_id.js";
import { getToolRuntimeAssetPath } from "../tools/tool-defaults.js";
import { USER_GROUPS, groupForUser } from "./moderation_groups.js";
import RateLimitCommon from "./rate_limit_common.js";

/** @import { AppConfigModule, AppIdentityModule, LiveBoardMessage, RateLimitKind } from "../../types/app-runtime" */

const RATE_LIMIT_KINDS = /** @type {RateLimitKind[]} */ (
  RateLimitCommon.RATE_LIMIT_KINDS
);

export class AssetModule {
  /** @param {string} assetPath */
  resolveAssetPath(assetPath) {
    if (/^(?:\.{1,2}\/|\/|data:|https?:\/\/)/.test(assetPath)) return assetPath;
    return new URL(`../${assetPath}`, import.meta.url).href;
  }

  /**
   * @param {string} toolName
   * @param {string} assetFile
   */
  getToolAssetUrl(toolName, assetFile) {
    return this.resolveAssetPath(getToolRuntimeAssetPath(toolName, assetFile));
  }
}

export class InteractionModule {
  constructor() {
    this.drawingEvent = true;
    this.showMarker = true;
    this.showOtherCursors = true;
    this.showMyCursor = true;
    this.ownCursorSuppressionOwners = new Set();
  }

  /**
   * @param {string} owner
   * @returns {{release: () => void}}
   */
  suppressOwnCursor(owner) {
    this.ownCursorSuppressionOwners.add(owner);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.ownCursorSuppressionOwners.delete(owner);
      },
    };
  }

  /** @param {string} owner */
  releaseOwner(owner) {
    this.ownCursorSuppressionOwners.delete(owner);
  }

  releaseAll() {
    this.ownCursorSuppressionOwners.clear();
  }

  /** @returns {boolean} */
  isOwnCursorSuppressed() {
    return this.ownCursorSuppressionOwners.size > 0;
  }
}

export class IdModule {
  generator = createCreatorIdGenerator(
    crypto.getRandomValues(new Uint32Array(1))[0] ?? 0,
  );
  alias = "";
  serverTime = 0;
  receivedAt = 0;

  /** @param {string} alias @param {number} serverTime */
  setCreatorIdentity(alias, serverTime) {
    this.alias = alias;
    this.generator.resync(serverTime);
    this.serverTime = serverTime;
    this.receivedAt = performance.now();
  }

  clearCreatorIdentity() {
    this.alias = "";
  }

  /** @param {string} prefix */
  generateCreatorID(prefix) {
    return this.generator.generate(
      prefix,
      Math.floor(this.serverTime + performance.now() - this.receivedAt),
      this.alias,
    );
  }

  generateUID(prefix = "") {
    return prefix + crypto.getRandomValues(new Uint32Array(4)).join("-");
  }
}

export class RateLimitModule {
  #config;
  #identity;
  #access;

  /**
   * @param {AppConfigModule} config
   * @param {AppIdentityModule} identity
   * @param {Pick<import("../../types/app-runtime").AppToolsState["access"], "boardState">} access
   */
  constructor(config, identity, access) {
    this.#access = access;
    this.#config = config;
    this.#identity = identity;
  }

  /** @param {RateLimitKind} kind */
  getRateLimitDefinition(kind) {
    const configured = this.#config.serverConfig.RATE_LIMITS?.[kind];
    if (configured) return configured;

    return {
      limit: 0,
      anonymousLimit: 0,
      periodMs: 0,
    };
  }

  /** @param {RateLimitKind} kind */
  getEffectiveRateLimit(kind) {
    const definition = RateLimitCommon.getEffectiveRateLimitDefinition(
      this.getRateLimitDefinition(kind),
      this.#identity.boardName,
    );
    definition.limit *=
      USER_GROUPS[groupForUser(this.#access.boardState)].rateMultiplier;
    return definition;
  }

  /** @param {LiveBoardMessage} message */
  getBufferedWriteCosts(message) {
    return RATE_LIMIT_KINDS.reduce(
      (costs, kind) => {
        costs[kind] =
          kind === "destructive" && this.#access.boardState.canClear
            ? 0
            : RateLimitCommon.getRateLimitCost(kind, message);
        return costs;
      },
      /** @type {import("../../types/app-runtime").RateLimitCosts} */ ({}),
    );
  }
}
