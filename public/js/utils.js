export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);
export const money = (value) => new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(value);
const germanDateFormatter = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC"
});
const germanDateTimeFormatter = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  timeZone: "Europe/Berlin"
});
export const date = (value) => {
  const [year, month, day] = String(value).slice(0, 10).split("-").map(Number);
  return year && month && day
    ? germanDateFormatter.format(new Date(Date.UTC(year, month - 1, day)))
    : String(value ?? "–");
};
export const dateTime = (value) => {
  if (!value) return "–";
  const normalized = String(value).includes("T") ? String(value) : String(value).replace(" ", "T");
  const timestamp = /(?:Z|[+-]\d{2}:\d{2})$/i.test(normalized) ? normalized : `${normalized}Z`;
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? "–" : germanDateTimeFormatter.format(parsed);
};
export const dateTimeLocal = (value) => {
  if (!value) return "–";
  const [day, time = ""] = String(value).split("T");
  return time ? `${date(day)} · ${time.slice(0, 5)}` : dateTime(value);
};
export function timeInput(id, name, value, { min, max, quarters = false } = {}) {
  const minutesPattern = quarters ? "(00|15|30|45)" : "[0-5][0-9]";
  return `<input id="${id}" name="${name}" type="text" inputmode="text" pattern="([01][0-9]|2[0-3]):${minutesPattern}"
    maxlength="5" placeholder="HH:MM" title="Uhrzeit im 24-Stunden-Format, z. B. 08:30"
    autocomplete="off" required value="${escapeHtml(value)}"${min ? ` data-min="${escapeHtml(min)}"` : ""}${max ? ` data-max="${escapeHtml(max)}"` : ""}>`;
}
export const localDateValue = (value = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(value);
  const part = (type) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
};
