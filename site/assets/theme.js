// Light/dark theme: follows the system unless the header toggle picked one.
// Loaded as a plain script in <head> so the page never flashes the wrong theme.
(() => {
  const KEY = "theme";   // "light" | "dark"; absent = follow the system
  const LABEL = { auto: "◐ Auto", light: "☀ Light", dark: "☾ Dark" };
  const read = () => { try { return localStorage.getItem(KEY) || "auto"; } catch { return "auto"; } };
  const apply = (mode) => {
    if (mode === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", mode);
  };
  apply(read());
  let show = () => {};

  document.addEventListener("DOMContentLoaded", () => {
    const nav = document.querySelector(".nav");
    if (!nav) return;
    const b = document.createElement("button");
    b.className = "theme-btn";
    show = (mode) => {
      b.textContent = LABEL[mode];
      const sysDark = matchMedia("(prefers-color-scheme: dark)").matches;
      const next = mode === "auto" ? (sysDark ? "light" : "dark") : (mode === "dark") === sysDark ? "automatic" : sysDark ? "dark" : "light";
      b.title = `Theme: ${mode === "auto" ? `following the system (${sysDark ? "dark" : "light"})` : mode}. Click for ${next}`;
      b.setAttribute("aria-label", b.title);
    };
    show(read());
    b.addEventListener("click", () => {
      // from Auto, go to the opposite of the system first, so the first click always changes something
      const sysDark = matchMedia("(prefers-color-scheme: dark)").matches;
      const order = sysDark ? ["auto", "light", "dark"] : ["auto", "dark", "light"];
      const mode = order[(order.indexOf(read()) + 1) % order.length];
      try { mode === "auto" ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, mode); } catch {}
      apply(mode);
      show(mode);
    });
    nav.appendChild(b);
  });

  // another tab changed it
  window.addEventListener("storage", (e) => { if (e.key === KEY) { apply(read()); show(read()); } });
})();
