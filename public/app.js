// Registers the service worker so the app can be installed on a phone's home screen.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
