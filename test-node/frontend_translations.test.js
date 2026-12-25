const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const TRANSLATIONS_PATH = path.join(
  __dirname,
  "..",
  "server",
  "http",
  "translations.json",
);

/** @param {string} raw */
function i18nKey(raw) {
  return raw.toLowerCase().replace(/[ -]/g, "_");
}

test("frontend translation catalog covers rendered and runtime UI keys", async () => {
  const translations = JSON.parse(fs.readFileSync(TRANSLATIONS_PATH, "utf8"));
  const { MODERATION_RULES } = await import(
    "../client-data/js/moderation_rules.js"
  );
  const { USER_GROUPS } = await import(
    "../client-data/js/moderation_groups.js"
  );
  const ruleKeys = MODERATION_RULES.flatMap((rule) => [
    rule.titleKey,
    ...rule.bodyKeys,
  ]);
  const reputationRuleKeys = [
    "rules_reputation_title",
    "rules_reputation_intro",
    "rules_reputation_keeps_board_writable",
    "rules_reputation_lower",
    ...Object.values(USER_GROUPS).flatMap(({ rulesKey }) =>
      rulesKey ? [rulesKey] : [],
    ),
  ];
  const requiredKeys = [
    "personal_information_warning",
    "personal_information_dismiss",
    "anonymous_welcome_title",
    "anonymous_welcome_rules",
    "anonymous_welcome_safety",
    "anonymous_welcome_read_rules",
    "anonymous_welcome_dismiss",
    "moderation_unavailable_title",
    "moderation_unavailable_message",
    "personal_information_auto_report",
    "rules_safety_link",
    "board_name_placeholder",
    "active_bans_count",
    "banned_at",
    "ban_reason_unspecified",
    "unban",
    "unban_user",
    "ban",
    "ban_user",
    "ban_user_confirmation",
    "back_to_home",
    "cancel",
    "clear",
    "click_to_zoom",
    "collaborative_whiteboard",
    "community_rules_link",
    "community_rules_title",
    "community_rules_intro",
    "community_rules_warnings",
    "community_rules_bans",
    "connected_user_idle",
    "connected_user_joined_now_title",
    "connected_user_joined_title",
    "connected_user_left",
    "connected_user_now",
    "color",
    "create_private_board",
    "cursor",
    "download",
    "ellipse",
    "eraser",
    "grid",
    "hand",
    "index_title",
    "introduction_paragraph",
    "keyboard shortcut",
    "loading",
    "mark_friend",
    "make_temporary_moderator",
    "mousewheel",
    "moderation_acknowledge",
    "moderation_ban_body",
    "moderation_ban_title",
    "moderation_countdown",
    "moderation_countdown_done",
    "moderation_rule_focus",
    "moderation_rule_prompt",
    "moderation_warning_body",
    "moderation_warning_title",
    "named_private_board_description",
    "opacity",
    "open_board",
    "open_public_board",
    "pencil",
    "peer_report_disconnect_body",
    "peer_report_disconnect_title",
    "please_zoom_in_to_draw",
    "private_board_description",
    "public_board_description",
    "rate_limit_disconnect_message",
    "recent_boards",
    "rectangle",
    "report_sent",
    "ban_applied",
    "relative_days_short",
    "relative_hours_short",
    "relative_minutes_short",
    "relative_seconds_short",
    "remove_friend",
    "revoke_temporary_moderator",
    "report",
    "report_user",
    "report_board",
    "report_board_message",
    "report_failed",
    ...ruleKeys,
    ...reputationRuleKeys,
    "selector",
    "share_instructions",
    "size",
    "slow_down_briefly",
    "straight-line",
    "tagline",
    "text",
    "turnstile_status_prefix",
    "cookie_required",
    "unknown_error_reload_page",
    "user_report_notice",
    "users",
    "users_count",
    "view_source",
    "warn",
    "white-out",
    "zoom",
  ].map(i18nKey);

  for (const [language, catalog] of Object.entries(translations)) {
    const missing = requiredKeys.filter((key) => !(key in catalog));
    assert.deepEqual(missing, [], `${language} is missing UI translations`);
    for (const key of [
      "relative_days_short",
      "relative_hours_short",
      "relative_minutes_short",
      "relative_seconds_short",
    ]) {
      assert.match(
        catalog[key],
        /\{count\}/,
        `${language}.${key} must include {count}`,
      );
    }
    assert.match(
      catalog.ban_user_confirmation,
      /\{name\}/,
      `${language}.ban_user_confirmation must include {name}`,
    );
    assert.match(
      catalog.connected_user_joined_title,
      /\{relative_time\}/,
      `${language}.connected_user_joined_title must include {relative_time}`,
    );
    assert.match(
      catalog.moderation_rule_prompt,
      /\{name\}/,
      `${language}.moderation_rule_prompt must include {name}`,
    );
    assert.match(
      catalog.moderation_countdown,
      /\{time\}/,
      `${language}.moderation_countdown must include {time}`,
    );
    for (const key of [
      "ban_user",
      "mark_friend",
      "remove_friend",
      "revoke_temporary_moderator",
      "report_user",
    ]) {
      assert.match(
        catalog[key],
        /\{name\}/,
        `${language}.${key} must include {name}`,
      );
    }
    assert.match(
      catalog.users_count,
      /\{count\}/,
      `${language}.users_count must include {count}`,
    );
    assert.match(
      catalog.personal_information_auto_report,
      /\{reported\}/,
      `${language}.personal_information_auto_report must include {reported}`,
    );
    if (language !== "en") {
      for (const key of [
        "personal_information_warning",
        "personal_information_dismiss",
        "moderation_unavailable_title",
        "moderation_unavailable_message",
        "personal_information_auto_report",
        ...ruleKeys,
        ...reputationRuleKeys,
        "community_rules_intro",
        "community_rules_warnings",
        "community_rules_bans",
        "warn",
        "moderation_warning_title",
        "moderation_warning_body",
        "moderation_ban_title",
        "moderation_ban_body",
        "moderation_acknowledge",
        "moderation_rule_prompt",
        "moderation_rule_focus",
        "moderation_countdown",
        "moderation_countdown_done",
        "peer_report_disconnect_title",
        "peer_report_disconnect_body",
        "ban_user",
        "mark_friend",
        "make_temporary_moderator",
        "remove_friend",
        "revoke_temporary_moderator",
        "report_user",
        "report_board",
        "report_board_message",
        "report_failed",
        "report_sent",
        "ban_applied",
        "users_count",
      ]) {
        assert.notEqual(
          catalog[key],
          translations.en[key],
          `${language}.${key} must be localized`,
        );
      }
    }
  }
});
