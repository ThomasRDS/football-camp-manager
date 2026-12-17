import { notice, state } from "./state.js";

export async function api(url, options = {}) {
  const headers = { ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...options.headers };
  if (options.method && options.method !== "GET" && state.csrfToken) headers["X-CSRF-Token"] = state.csrfToken;
  const response = await fetch(url, { ...options, headers, cache: "no-store" });
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 404 && !data.error) {
      throw new Error("Diese Funktion ist im laufenden Server noch nicht geladen. Bitte die App mit \u201Enpm start\u201C neu starten.");
    }
    throw new Error(data.error || "Die Anfrage ist fehlgeschlagen.");
  }
  return data;
}

export function showNotice(message, error = false) {
  notice.textContent = message;
  notice.classList.toggle("error", error);
  notice.classList.add("show");
  window.setTimeout(() => notice.classList.remove("show"), 3500);
}
