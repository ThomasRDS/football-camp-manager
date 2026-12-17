import { escapeHtml } from "./utils.js";
import { showNotice } from "./api.js";

export function showAppDialog({ title, message, html = "", confirmLabel = "Bestätigen", cancelLabel = "Abbrechen",
  danger = false, inputLabel = "", inputValue = "", readOnly = false, copyButton = false }) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "app-dialog";
    const form = document.createElement("form");
    form.method = "dialog";
    const heading = document.createElement("h2");
    heading.textContent = title;
    if (html) {
      const description = document.createElement("div");
      description.className = "app-dialog-message";
      description.innerHTML = html;
      form.append(heading, description);
    } else {
      const description = document.createElement("p");
      description.className = "app-dialog-message";
      description.textContent = message;
      form.append(heading, description);
    }
    let input = null;
    if (inputLabel) {
      const label = document.createElement("label");
      label.className = "field";
      label.textContent = inputLabel;
      input = document.createElement("input");
      input.type = "text";
      input.value = inputValue;
      input.readOnly = readOnly;
      if (readOnly) input.classList.add("app-dialog-password");
      label.append(input);
      form.append(label);
    }
    const actions = document.createElement("div");
    actions.className = "app-dialog-actions";
    if (copyButton && input) {
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "button";
      copy.textContent = "Kopieren";
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(input.value);
          showNotice("In die Zwischenablage kopiert.");
        } catch (error) {
          showNotice(`Kopieren nicht möglich: ${error.message}`, true);
        }
      });
      actions.append(copy);
    }
    if (cancelLabel) {
      const cancel = document.createElement("button");
      cancel.type = "submit";
      cancel.value = "cancel";
      cancel.className = "button";
      cancel.textContent = cancelLabel;
      actions.append(cancel);
    }
    const confirm = document.createElement("button");
    confirm.type = "submit";
    confirm.value = "confirm";
    confirm.className = danger ? "button danger" : "button primary";
    confirm.textContent = confirmLabel;
    actions.append(confirm);
    form.append(actions);
    dialog.append(form);
    document.body.append(dialog);
    dialog.addEventListener("close", () => {
      const accepted = dialog.returnValue === "confirm";
      resolve(accepted ? (input ? input.value : true) : null);
      dialog.remove();
    }, { once: true });
    dialog.showModal();
    if (input && !readOnly) input.focus();
    else confirm.focus();
  });
}

export async function confirmDialog(message, options = {}) {
  return (await showAppDialog({ title: "Bitte bestätigen", message, ...options })) === true;
}

export async function promptDialog(message, initialValue = "", options = {}) {
  return showAppDialog({
    title: options.title ?? "Angabe eingeben",
    message,
    inputLabel: options.inputLabel ?? "Eingabe",
    inputValue: initialValue,
    confirmLabel: options.confirmLabel ?? "Weiter",
    ...options
  });
}

export function openEditDialog({ title, contentHtml, onSubmit, submitLabel = "Speichern" }) {
  const dialog = document.createElement("dialog");
  dialog.className = "app-dialog app-dialog-edit";
  dialog.innerHTML = `<form method="dialog"><h2>${escapeHtml(title)}</h2>
    <div class="app-dialog-content">${contentHtml}</div>
    <div class="app-dialog-actions">
      <button class="button" type="button" data-dialog-cancel>Abbrechen</button>
      <button class="button primary" type="submit">${escapeHtml(submitLabel)}</button>
    </div></form>`;
  document.body.append(dialog);
  dialog.querySelector("[data-dialog-cancel]").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = dialog.querySelector("form");
    try {
      const keepOpen = await onSubmit(form);
      if (keepOpen !== true) dialog.close();
    } catch (error) {
      showNotice(error.message, true);
    }
  });
  dialog.showModal();
  return dialog;
}
