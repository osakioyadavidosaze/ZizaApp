const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  net,
  Notification,
  protocol,
  session,
} = require("electron");

const appScheme = "ziza";
const appHost = "app";
const staticDirectory = path.join(__dirname, "..", "out");
let handlersRegistered = false;

ipcMain.on("ziza:notification", (event, payload) => {
  const senderUrl = event.senderFrame?.url ?? "";
  if (!senderUrl.startsWith(`${appScheme}://${appHost}/`)) return;
  if (typeof payload?.title !== "string" || typeof payload?.body !== "string") return;
  const notification = new Notification({
    title: payload.title.slice(0, 120),
    body: payload.body.slice(0, 500),
  });
  notification.on("click", () => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return;
    window.show();
    window.focus();
    const route = typeof payload.route === "string" && payload.route.startsWith("/") && !payload.route.startsWith("//")
      ? payload.route
      : "/chat/";
    window.webContents.send("ziza:notification-click", route);
  });
  notification.show();
});

protocol.registerSchemesAsPrivileged([
  {
    scheme: appScheme,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

function staticFileForRequest(requestUrl) {
  const parsed = new URL(requestUrl);
  if (parsed.hostname !== appHost) return null;
  let pathname;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  const route = pathname === "/"
    ? "/index.html"
    : pathname.replace(/\/+$/, "");
  const candidates = [
    path.join(staticDirectory, route),
    path.join(staticDirectory, `${route}.html`),
    path.join(staticDirectory, route, "index.html"),
  ];
  return candidates.find((candidate) => {
    const relative = path.relative(staticDirectory, candidate);
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  }) ?? null;
}

async function createWindow() {
  if (!handlersRegistered) {
    await protocol.handle(appScheme, async (request) => {
      const filePath = staticFileForRequest(request.url);
      if (!filePath) return new Response("Not found", { status: 404 });
      try {
        return await net.fetch(pathToFileURL(filePath).toString());
      } catch (error) {
        console.error("Could not load a static app file.", error);
        return new Response("Could not load the app.", { status: 500 });
      }
    });
    const appSession = session.defaultSession;
    appSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const isAppPage = webContents.getURL().startsWith(`${appScheme}://${appHost}/`);
      const allowedMedia = permission === "media"
        && isAppPage
        && (details.mediaTypes ?? []).every((type) => type === "audio" || type === "video");
      callback(allowedMedia);
    });
    appSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => Boolean(
      permission === "media"
      && webContents?.getURL().startsWith(`${appScheme}://${appHost}/`)
      && requestingOrigin.startsWith(`${appScheme}://${appHost}`),
    ));
    appSession.setDisplayMediaRequestHandler(async (request, callback) => {
      const sources = await desktopCapturer.getSources({ types: ["screen", "window"] });
      if (!sources.length) {
        callback({});
        return;
      }
      const { response } = await dialog.showMessageBox({
        type: "question",
        title: "Share your screen",
        message: "Choose a screen or window to share",
        buttons: [...sources.map((source) => source.name), "Cancel"],
        cancelId: sources.length,
        defaultId: 0,
      });
      if (response >= sources.length) {
        callback({});
        return;
      }
      callback({
        video: sources[response],
        audio: request.audioRequested ? "loopback" : undefined,
      });
    });
    appSession.on("will-download", (_event, item) => {
      item.setSaveDialogOptions({
        defaultPath: path.basename(item.getFilename()),
        title: "Save downloaded file",
      });
    });
    handlersRegistered = true;
  }

  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 360,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(`${appScheme}://${appHost}/`)) return { action: "deny" };
    return { action: "allow" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`${appScheme}://${appHost}/`)) event.preventDefault();
  });
  await window.loadURL(`${appScheme}://${appHost}/`);
}

app.whenReady().then(() => createWindow()).catch((error) => {
  console.error("Could not start Ziza.", error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) void createWindow();
});
