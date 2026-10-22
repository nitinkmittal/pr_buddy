// Apply the cached theme before first paint (kept out of index.html so the CSP can forbid inline scripts).
try {
  const theme = localStorage.getItem("pr-buddy-theme");
  if (theme && theme !== "system") document.documentElement.dataset.theme = theme;
} catch { /* storage unavailable: the shared theme arrives with the first update */ }
