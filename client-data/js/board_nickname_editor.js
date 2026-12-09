import { normalizeNickname } from "./nickname.js";
import { SocketEvents } from "./socket_events.js";
import { createUiTemplate } from "./ui_template.js";

const editorTemplate = createUiTemplate(`
  <span class="nickname-editor">
    <button class="nickname-trigger" type="button" dir="auto"></button>
    <span class="nickname-field">
      <input type="text" dir="auto" autocomplete="off" spellcheck="false" />
      <button class="nickname-save" type="button">✓</button>
    </span>
  </span>
`);

/** @import { AppToolsState, ConnectedUser } from "../../types/app-runtime" */

/** @param {() => AppToolsState} getTools @param {HTMLElement} feedback */
export function createNicknameEditor(getTools, feedback) {
  const element = /** @type {HTMLElement} */ (editorTemplate());
  const trigger = /** @type {HTMLButtonElement} */ (element.firstElementChild);
  const field = /** @type {HTMLElement} */ (element.lastElementChild);
  element.replaceChildren(trigger);
  const input = /** @type {HTMLInputElement} */ (field.firstElementChild);
  const save = /** @type {HTMLButtonElement} */ (field.lastElementChild);
  const { i18n } = getTools();
  const label = i18n.t("nickname_edit");
  trigger.title = input.title = label;
  input.setAttribute("aria-label", label);
  input.setAttribute("aria-describedby", feedback.id);
  save.setAttribute("aria-label", i18n.t("nickname_save"));
  /** @type {ConnectedUser | undefined} */
  let user;
  let pending = false;
  let composing = false;

  /** @param {"invalid" | "rate_limited" | "unavailable" | null} reason */
  function showError(reason) {
    feedback.textContent = reason ? i18n.t(`nickname_${reason}`) : "";
    input.setAttribute("aria-invalid", String(reason === "invalid"));
  }

  function close(restoreFocus = true) {
    field.remove();
    trigger.hidden = false;
    showError(null);
    if (restoreFocus) trigger.focus();
  }

  trigger.addEventListener("click", () => {
    if (!user) return;
    input.value = user.nickname ?? "";
    input.placeholder = user.userId;
    trigger.hidden = true;
    element.append(field);
    validateDraft();
    input.focus();
    input.select();
  });

  function validateDraft() {
    const nickname = normalizeNickname(input.value);
    showError(nickname === undefined ? "invalid" : null);
    save.disabled = pending || nickname === undefined;
    return nickname;
  }

  function submit() {
    if (pending || composing) return;
    const nickname = validateDraft();
    if (nickname === undefined) return;
    const socket = getTools().connection.socket;
    if (!socket?.connected || socket.id !== user?.socketId) {
      showError("unavailable");
      return;
    }
    if (nickname === user?.nickname) {
      close();
      return;
    }
    pending = input.readOnly = save.disabled = true;
    let settled = false;
    const timeout = window.setTimeout(() => finish("unavailable"), 5000);
    /** @param {"invalid" | "rate_limited" | "unavailable" | null} reason */
    function finish(reason) {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      pending = input.readOnly = save.disabled = false;
      if (reason) showError(reason);
      else close(element.contains(document.activeElement));
    }
    socket.emit(
      SocketEvents.SET_NICKNAME,
      { nickname },
      (/** @type {unknown} */ result) => {
        if (!result || typeof result !== "object") finish("unavailable");
        else if ("ok" in result && result.ok === true) finish(null);
        else if (
          "reason" in result &&
          (result.reason === "invalid" || result.reason === "rate_limited")
        )
          finish(result.reason);
        else finish("unavailable");
      },
    );
  }

  input.addEventListener("compositionstart", () => {
    composing = true;
  });
  input.addEventListener("compositionend", () => {
    composing = false;
    validateDraft();
  });
  input.addEventListener("input", () => {
    if (!composing) validateDraft();
  });
  field.addEventListener("keydown", (event) => {
    if (composing || event.isComposing) return;
    if (
      event.key === "Escape" ||
      (event.key === "Enter" && event.target === input)
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Enter") submit();
      else if (!pending) close();
    }
  });
  save.addEventListener("click", () => {
    input.focus();
    submit();
  });

  return {
    element,
    /** @param {ConnectedUser} current */
    update(current) {
      user = current;
      const word = current.personalName ?? current.userId;
      if (trigger.textContent !== word) {
        trigger.textContent = word;
        trigger.setAttribute("aria-label", `${word}, ${label}`);
      }
    },
  };
}
