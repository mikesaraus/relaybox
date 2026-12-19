// Applies the saved theme (Light or Dark) before the page draws, so it never flashes the wrong colors.
// "System" is the default and follows the device's setting. app.js handles the picker.
try {
  const theme = localStorage.getItem('relaybox-theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch { /* storage blocked: follow the system */ }
