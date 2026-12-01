const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  showNotification(notification) {
    ipcRenderer.send("ziza:notification", notification);
  },
  onNotificationClick(callback) {
    const listener = (_event, route) => callback(route);
    ipcRenderer.on("ziza:notification-click", listener);
    return () => ipcRenderer.removeListener("ziza:notification-click", listener);
  },
});
