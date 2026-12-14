import { MODERATION_DURATION_OPTIONS } from "./moderation_rules.js";

export const UserGroup = Object.freeze(
  /** @type {const} */ ({
    PREVIOUSLY_BANNED: 0,
    NEW: 1,
    SPROUT: 2,
    REGULAR: 3,
    OLD_TIMER: 4,
    MODERATOR: 5,
  }),
);
/** @typedef {typeof UserGroup[keyof typeof UserGroup]} Group */

const minute = 60_000;
/** @type {Readonly<Record<Group, {emoji: string, labelKey: string, rulesKey?: string, rateMultiplier: number, activeDays: number, maxBanDurationMs: number, keepsBoardWritable?: boolean}>>} */
export const USER_GROUPS = Object.freeze({
  [UserGroup.PREVIOUSLY_BANNED]: {
    emoji: "🥀",
    labelKey: "reputation_previously_banned",
    rulesKey: "rules_reputation_previously_banned",
    rateMultiplier: 1,
    activeDays: 0,
    maxBanDurationMs: 0,
  },
  [UserGroup.NEW]: {
    emoji: "",
    labelKey: "reputation_new",
    rateMultiplier: 1,
    activeDays: 0,
    maxBanDurationMs: 0,
  },
  [UserGroup.SPROUT]: {
    emoji: "🌱",
    labelKey: "reputation_new",
    rulesKey: "rules_reputation_sprout",
    rateMultiplier: 2,
    activeDays: 2,
    maxBanDurationMs: 15 * minute,
  },
  [UserGroup.REGULAR]: {
    emoji: "🌿",
    labelKey: "reputation_regular",
    rulesKey: "rules_reputation_regular",
    rateMultiplier: 4,
    activeDays: 10,
    maxBanDurationMs: 30 * minute,
  },
  [UserGroup.OLD_TIMER]: {
    emoji: "🌷",
    labelKey: "reputation_old_timer",
    rulesKey: "rules_reputation_old_timer",
    rateMultiplier: 8,
    activeDays: 100,
    maxBanDurationMs: 24 * 60 * minute,
    keepsBoardWritable: true,
  },
  [UserGroup.MODERATOR]: {
    emoji: "🌸",
    labelKey: "reputation_moderator",
    rulesKey: "rules_reputation_moderator",
    rateMultiplier: 16,
    activeDays: Infinity,
    maxBanDurationMs: Math.max(
      ...MODERATION_DURATION_OPTIONS.map((option) => option.durationMs),
    ),
    keepsBoardWritable: true,
  },
});

const earnedGroups = Object.values(UserGroup)
  .filter((group) => {
    const { activeDays } = USER_GROUPS[group];
    return activeDays > 0 && Number.isFinite(activeDays);
  })
  .sort((a, b) => b - a);

export const MAX_REPUTATION_DAYS = Math.max(
  ...earnedGroups.map((group) => USER_GROUPS[group].activeDays),
);

/** @param {number} activeDays @param {boolean} previouslyBanned @returns {Group} */
export function reputationGroup(activeDays, previouslyBanned) {
  return (
    earnedGroups.find((group) => activeDays >= USER_GROUPS[group].activeDays) ??
    (previouslyBanned ? UserGroup.PREVIOUSLY_BANNED : UserGroup.NEW)
  );
}

/** @param {{group?: Group, canBan?: boolean}} user */
export function groupForUser(user) {
  if (
    typeof user.group === "number" &&
    Object.prototype.hasOwnProperty.call(USER_GROUPS, user.group)
  )
    return user.group;
  return user.canBan ? UserGroup.MODERATOR : UserGroup.NEW;
}

/** @param {Group} group */
export function canModerate(group) {
  return USER_GROUPS[group].maxBanDurationMs > 0;
}

/** @param {Group} actor @param {Group} target */
export function reportAction(actor, target) {
  if (!canModerate(actor)) return "report";
  return actor > target ? "moderate" : null;
}

/** @param {Group} actor @param {boolean} targetHasIdentity */
export function banDurationLimit(actor, targetHasIdentity) {
  // Earned moderators ban the target's cookie. An IP ban could affect peers or superiors.
  return actor === UserGroup.MODERATOR || targetHasIdentity
    ? USER_GROUPS[actor].maxBanDurationMs
    : 0;
}
