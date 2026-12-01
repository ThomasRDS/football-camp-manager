for (const year of document.querySelectorAll("#copyright-year")) {
  year.textContent = String(new Date().getFullYear());
}
