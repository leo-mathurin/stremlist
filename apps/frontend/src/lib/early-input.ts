declare global {
  interface Window {
    /** Stops the recording and gives the last action, if there was one. */
    takeEarlyAction?: () => (() => void) | null;
  }
}

/**
 * Runs in a page that shows before its JavaScript is ready. It holds back the
 * buttons and forms that nothing answers yet, and keeps the last one used.
 * Links work without it.
 */
export const EARLY_INPUT_SCRIPT = `{
let last = null;
const record = (event) => {
  if (event.type === "submit") {
    event.preventDefault();
    const form = event.target;
    last = () => form.requestSubmit();
  } else if (event.type === "click") {
    const button = event.target.closest("button");
    if (button?.type !== "button") return;
    last = () => button.click();
  }
  event.stopImmediatePropagation();
};
const types = ["click", "input", "submit"];
for (const type of types) document.addEventListener(type, record, true);
window.takeEarlyAction = () => {
  for (const type of types) document.removeEventListener(type, record, true);
  return last;
};
}`;

function announceTypedText(input: HTMLInputElement) {
  const typed = input.value;
  if (!typed) return;
  const { selectionStart, selectionEnd } = input;
  input.value = "";
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set?.call(input, typed);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  if (selectionStart !== null)
    input.setSelectionRange(selectionStart, selectionEnd);
}

/** Gives the app what the user typed and pressed before it was ready. */
export function replayEarlyInput() {
  const action = window.takeEarlyAction?.();
  if (action === undefined) return;
  delete window.takeEarlyAction;
  document.querySelectorAll("input").forEach(announceTypedText);
  if (action) setTimeout(action);
}
