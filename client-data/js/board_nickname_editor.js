import { normalizeNickname } from "./nickname.js";
import { SocketEvents } from "./socket_events.js";
import { createUiTemplate } from "./ui_template.js";

const editorTemplate = createUiTemplate(`
  <form class="nickname-editor">
    <button class="nickname-trigger" type="button" dir="auto"></button>
    <input type="text" dir="auto" autocomplete="off" spellcheck="false" />
    <button class="nickname-save" type="submit">✓</button>
  </form>
`);

/** @import { AppToolsState, ConnectedUser } from "../../types/app-runtime" */

/** @param {AppToolsState} tools @param {HTMLElement} feedback */
export function createNicknameEditor(tools, feedback) {
  const element = editorTemplate();
  const prefix = document.createTextNode("");
  const trigger = /** @type {HTMLButtonElement} */ (element.firstElementChild);
  const input = /** @type {HTMLInputElement} */ (
    element.querySelector("input")
  );
  const save = /** @type {HTMLButtonElement} */ (element.lastElementChild);
  element.replaceChildren(prefix, trigger);
  const label = tools.i18n.t("nickname_edit");
  trigger.title = input.title = label;
  input.setAttribute("aria-label", label);
  input.setAttribute("aria-describedby", feedback.id);
  save.setAttribute("aria-label", tools.i18n.t("nickname_save"));
  /** @type {ConnectedUser} */
  let user;

  /** @param {string} reason */
  function showError(reason) {
    feedback.textContent = reason ? tools.i18n.t(`nickname_${reason}`) : "";
    input.setAttribute(
      "aria-invalid",
      String(reason === "invalid" || reason === "taken"),
    );
  }

  function close() {
    const focused = element.contains(document.activeElement);
    element.replaceChildren(prefix, trigger);
    showError("");
    if (focused) trigger.focus();
  }

  trigger.addEventListener("click", () => {
    input.value = user.nickname ?? "";
    save.disabled = false;
    input.placeholder = user.userId;
    element.replaceChildren(prefix, input, save);
    input.focus();
    input.select();
  });

  function validateDraft() {
    save.disabled = normalizeNickname(input.value) === undefined;
    showError(save.disabled ? "invalid" : "");
  }
  input.addEventListener("input", (event) => {
    if (!(event instanceof InputEvent && event.isComposing)) validateDraft();
  });
  input.addEventListener("compositionend", validateDraft);
  element.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || !input.isConnected)
      return;
    event.preventDefault();
    event.stopPropagation();
    if (!input.readOnly) close();
  });
  element.addEventListener("submit", async (event) => {
    event.preventDefault();
    const nickname = normalizeNickname(input.value);
    if (input.readOnly || nickname === undefined) return;
    if (nickname === user.nickname) return close();
    const socket = tools.connection.socket;
    if (!socket?.connected || socket.id !== user.socketId)
      return showError("unavailable");
    input.focus();
    input.readOnly = save.disabled = true;
    try {
      const result = await socket
        .timeout(5000)
        .emitWithAck(SocketEvents.SET_NICKNAME, { nickname });
      if (result.ok) close();
      else showError(result.reason);
    } catch {
      showError("unavailable");
    } finally {
      input.readOnly = save.disabled = false;
    }
  });

  return {
    element,
    /** @param {ConnectedUser} current */
    update(current) {
      user = current;
      const network = `${current.networkWord} `;
      const word = current.name.slice(network.length);
      if (prefix.data !== network) prefix.data = network;
      if (trigger.textContent !== word) {
        trigger.textContent = word;
        trigger.setAttribute("aria-label", `${word}, ${label}`);
      }
    },
  };
}
