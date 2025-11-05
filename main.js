const {
  app,
  BrowserWindow,
  dialog,
  session,
  Menu,
  ipcMain,
  globalShortcut,
} = require('electron');
const fs = require('fs/promises');
const path = require('path');

const USER_AGENT =
  'Mozilla/5.0 (X11; Debian; Linux x86_64; rv:115.0) Gecko/20100101 Firefox/115.0';
const COOKIES_FILENAME = 'cookies.json';
const APP_VERSION = app.getVersion();
const isWindows = process.platform === 'win32';
const WINDOWS_STEALTH_SHORTCUT = 'Super+Shift+W';

const LOCALES = {
  en: {
    appName: 'WWFlex',
    selectFolderTitle: 'Select folder to store WhatsApp session cookies',
    selectFolderMessage: 'Cookies will be stored in this folder.',
    menuFile: 'File',
    menuHelp: 'Help',
    menuAbout: 'About WWFlex',
    menuQuit: 'Quit WWFlex',
    menuRenameWindow: 'Rename Window...',
    aboutDialogTitle: 'About WWFlex',
    aboutDialogText:
      `WWFlex version ${APP_VERSION} a simple way to run whatsapp portably. Initially created to solve a local challenge with partially locked laptops.`,
    renameDialogTitle: 'Rename Window',
    renameDialogLabel: 'Enter a new window title:',
    renameDialogConfirm: 'Rename',
    renameDialogCancel: 'Cancel',
    loadCookieWarning: (name, error) =>
      `Failed to load cookie ${name}: ${error}`,
    loadCookieGenericWarning: (error) =>
      `Could not load cookies: ${error}`,
    saveCookieWarning: (error) => `Failed to save cookies: ${error}`,
    loadFailureMessage: (code, description) =>
      `Failed to load WhatsApp Web (${code}): ${description}`,
  },
  de: {
    appName: 'WWFlex',
    selectFolderTitle: 'Ordner für WhatsApp-Cookies auswählen',
    selectFolderMessage: 'In diesem Ordner werden die Cookies gespeichert.',
    menuFile: 'Datei',
    menuHelp: 'Hilfe',
    menuAbout: 'Über WWFlex',
    menuQuit: 'WWFlex beenden',
    menuRenameWindow: 'Fenster umbenennen...',
    aboutDialogTitle: 'Über WWFlex',
    aboutDialogText:
      `WWFlex Version ${APP_VERSION} eine einfache Möglichkeit, WhatsApp portabel zu nutzen. Ursprünglich erstellt, um eine lokale Herausforderung mit teilweise gesperrten Laptops zu lösen.`,
    renameDialogTitle: 'Fenster umbenennen',
    renameDialogLabel: 'Neuen Fensternamen eingeben:',
    renameDialogConfirm: 'Umbenennen',
    renameDialogCancel: 'Abbrechen',
    loadCookieWarning: (name, error) =>
      `Cookie ${name} konnte nicht geladen werden: ${error}`,
    loadCookieGenericWarning: (error) =>
      `Cookies konnten nicht geladen werden: ${error}`,
    saveCookieWarning: (error) => `Cookies konnten nicht gespeichert werden: ${error}`,
    loadFailureMessage: (code, description) =>
      `WhatsApp Web konnte nicht geladen werden (${code}): ${description}`,
  },
};

let storageDirectory = null;
let quitting = false;
let mainWindow = null;
let strings = LOCALES.en;
let notificationsSilenced = false;

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SILENCE_NOTIFICATIONS_SCRIPT = `
  (() => {
    try {
      if (window.__wwflexNotificationSilenced) {
        return;
      }
      const OriginalNotification = window.Notification;
      if (!OriginalNotification) {
        window.__wwflexNotificationSilenced = true;
        return;
      }
      window.__wwflexOriginalNotification = OriginalNotification;
      const SilentNotification = function () {
        return null;
      };
      if (typeof OriginalNotification.requestPermission === 'function') {
        SilentNotification.requestPermission = OriginalNotification.requestPermission.bind(OriginalNotification);
      }
      Object.defineProperty(SilentNotification, 'permission', {
        configurable: true,
        enumerable: true,
        get() {
          return OriginalNotification.permission;
        },
      });
      window.Notification = SilentNotification;
      window.__wwflexNotificationSilenced = true;
    } catch (error) {
      console.error('WWFlex failed to silence notifications', error);
    }
  })();
`;

const RESTORE_NOTIFICATIONS_SCRIPT = `
  (() => {
    try {
      if (!window.__wwflexNotificationSilenced) {
        return;
      }
      if (window.__wwflexOriginalNotification) {
        window.Notification = window.__wwflexOriginalNotification;
      }
      window.__wwflexNotificationSilenced = false;
    } catch (error) {
      console.error('WWFlex failed to restore notifications', error);
    }
  })();
`;

function resolveStrings() {
  const locale = app.getLocale();
  const normalized = (locale || 'en').split('-')[0].toLowerCase();
  return LOCALES[normalized] || LOCALES.en;
}

async function pickStorageDirectory() {
  const result = await dialog.showOpenDialog({
    title: strings.selectFolderTitle,
    properties: ['openDirectory', 'createDirectory'],
    message: strings.selectFolderMessage,
  });

  if (result.canceled || !result.filePaths?.[0]) {
    return null;
  }

  return result.filePaths[0];
}

async function loadCookies(cookiesPath) {
  try {
    const data = await fs.readFile(cookiesPath, 'utf8');
    const cookies = JSON.parse(data);
    for (const cookie of cookies) {
      try {
        await session.defaultSession.cookies.set(cookie);
      } catch (error) {
        console.warn(strings.loadCookieWarning(cookie.name, error.message));
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(strings.loadCookieGenericWarning(error.message));
    }
  }
}

function cookieToSerializable(cookie) {
  const domain = cookie.domain.startsWith('.')
    ? cookie.domain.substring(1)
    : cookie.domain;

  const protocol = cookie.secure ? 'https://' : 'http://';
  const url = `${protocol}${domain}${cookie.path}`;

  return {
    url,
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    expirationDate: cookie.expirationDate,
    sameSite: cookie.sameSite,
  };
}

async function saveCookies(cookiesPath) {
  try {
    const cookies = await session.defaultSession.cookies.get({});
    const serializable = cookies.map(cookieToSerializable);
    await fs.writeFile(cookiesPath, JSON.stringify(serializable, null, 2), 'utf8');
  } catch (error) {
    console.warn(strings.saveCookieWarning(error.message));
  }
}

function applyNotificationPreference() {
  if (!mainWindow) {
    return;
  }

  const script = notificationsSilenced
    ? SILENCE_NOTIFICATIONS_SCRIPT
    : RESTORE_NOTIFICATIONS_SCRIPT;

  mainWindow.webContents.executeJavaScript(script).catch(() => {
    // Intentionally ignore errors; script will retry on next reload.
  });
}

function setNotificationsSilenced(silenced) {
  if (!isWindows) {
    return;
  }

  notificationsSilenced = Boolean(silenced);
  if (mainWindow && mainWindow.webContents.getURL()) {
    applyNotificationPreference();
  }
}

function toggleWindowVisibilityAndNotifications() {
  if (!isWindows || !mainWindow) {
    return;
  }

  const isCurrentlyVisible = mainWindow.isVisible() && !mainWindow.isMinimized();

  if (isCurrentlyVisible) {
    setNotificationsSilenced(true);
    mainWindow.hide();
  } else {
    mainWindow.show();
    mainWindow.focus();
    setNotificationsSilenced(false);
  }
}

function createWindow() {
  if (mainWindow) {
    return mainWindow;
  }

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: strings.appName,
    backgroundColor: '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.webContents.setUserAgent(USER_AGENT);
  mainWindow.loadURL('https://web.whatsapp.com', { userAgent: USER_AGENT });

  const ensureVisible = () => {
    if (!mainWindow) {
      return;
    }
    if (!mainWindow.isVisible()) {
      mainWindow.show();
    }
    if (!mainWindow.isFocused()) {
      mainWindow.focus();
    }
  };

  mainWindow.on('ready-to-show', ensureVisible);
  mainWindow.webContents.on('did-finish-load', () => {
    ensureVisible();
    if (isWindows) {
      applyNotificationPreference();
    }
  });
  mainWindow.once('show', () => {
    mainWindow.focus();
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error(strings.loadFailureMessage(errorCode, errorDescription));
    ensureVisible();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  return mainWindow;
}

async function ensureStorageDirectory() {
  storageDirectory = await pickStorageDirectory();
  if (!storageDirectory) {
    app.quit();
    return false;
  }

  const cookiesPath = path.join(storageDirectory, COOKIES_FILENAME);
  await loadCookies(cookiesPath);

  return cookiesPath;
}

function setupShutdownHandler(cookiesPath) {
  app.on('before-quit', (event) => {
    if (quitting) {
      return;
    }

    event.preventDefault();
    quitting = true;

    saveCookies(cookiesPath)
      .catch(() => {
        // Errors already logged in saveCookies.
      })
      .finally(() => {
        app.quit();
      });
  });
}

function promptForWindowTitle(currentTitle) {
  return new Promise((resolve) => {
    if (!isWindows || !mainWindow) {
      resolve(null);
      return;
    }

    const responseChannel = `wwflex-window-title-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}`;
    const promptWindow = new BrowserWindow({
      width: 420,
      height: 200,
      resizable: false,
      parent: mainWindow,
      modal: true,
      show: false,
      title: strings.renameDialogTitle,
      backgroundColor: '#ffffff',
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
      },
    });

    let resolved = false;

    const finish = (value) => {
      if (resolved) {
        return;
      }
      resolved = true;
      ipcMain.removeAllListeners(responseChannel);
      if (promptWindow && !promptWindow.isDestroyed()) {
        promptWindow.close();
      }
      resolve(value);
    };

    ipcMain.once(responseChannel, (_event, payload = {}) => {
      if (payload.canceled) {
        finish(null);
      } else {
        const value =
          typeof payload.value === 'string' ? payload.value.trim() : null;
        finish(value || null);
      }
    });

    promptWindow.on('closed', () => {
      finish(null);
    });

    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="UTF-8" />
          <title>${escapeHtml(strings.renameDialogTitle)}</title>
          <style>
            body {
              font-family: sans-serif;
              margin: 20px;
            }
            label {
              display: block;
              margin-bottom: 8px;
            }
            input[type="text"] {
              width: 100%;
              padding: 8px;
              box-sizing: border-box;
            }
            .actions {
              margin-top: 16px;
              text-align: right;
            }
            button {
              margin-left: 8px;
              padding: 6px 12px;
            }
          </style>
        </head>
        <body>
          <form id="rename-form">
            <label for="window-title">${escapeHtml(strings.renameDialogLabel)}</label>
            <input id="window-title" type="text" value="${escapeHtml(
              currentTitle || ''
            )}" autofocus />
            <div class="actions">
              <button type="button" id="cancel">${escapeHtml(
                strings.renameDialogCancel
              )}</button>
              <button type="submit" id="confirm">${escapeHtml(
                strings.renameDialogConfirm
              )}</button>
            </div>
          </form>
          <script>
            const { ipcRenderer } = require('electron');
            const channel = ${JSON.stringify(responseChannel)};
            const form = document.getElementById('rename-form');
            const input = document.getElementById('window-title');
            const cancelButton = document.getElementById('cancel');

            form.addEventListener('submit', (event) => {
              event.preventDefault();
              ipcRenderer.send(channel, { value: input.value, canceled: false });
            });

            cancelButton.addEventListener('click', () => {
              ipcRenderer.send(channel, { canceled: true });
            });

            window.addEventListener('keydown', (event) => {
              if (event.key === 'Escape') {
                ipcRenderer.send(channel, { canceled: true });
              }
            });

            window.addEventListener('DOMContentLoaded', () => {
              input.focus();
              input.select();
            });
          </script>
        </body>
      </html>
    `;

    promptWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    promptWindow.once('ready-to-show', () => {
      promptWindow.show();
    });
  });
}

async function handleRenameWindow() {
  if (!isWindows || !mainWindow) {
    return;
  }

  const currentTitle = mainWindow.getTitle();
  const newTitle = await promptForWindowTitle(currentTitle);
  if (newTitle) {
    mainWindow.setTitle(newTitle);
  }
}

function showAboutDialog() {
  dialog.showMessageBox({
    title: strings.aboutDialogTitle,
    message: strings.aboutDialogTitle,
    detail: strings.aboutDialogText,
    buttons: ['OK'],
    type: 'info',
  });
}

function createAppMenu() {
  const template = [];

  const aboutMenuItem = () => ({
    label: strings.menuAbout,
    click: showAboutDialog,
  });

  if (process.platform === 'darwin') {
    template.push({
      label: strings.appName,
      submenu: [
        aboutMenuItem(),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: strings.menuQuit },
      ],
    });

    template.push({
      label: strings.menuFile,
      submenu: [{ role: 'close' }],
    });
  } else {
    if (isWindows) {
      template.push({
        label: strings.menuFile,
        submenu: [
          {
            label: strings.menuRenameWindow,
            click: handleRenameWindow,
          },
          { type: 'separator' },
          { role: 'quit', label: strings.menuQuit },
        ],
      });
    } else {
      template.push({
        label: strings.menuFile,
        submenu: [{ role: 'quit', label: strings.menuQuit }],
      });
    }
  }

  template.push({
    label: strings.menuHelp,
    submenu: [aboutMenuItem()],
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerWindowsHotkey() {
  if (!isWindows) {
    return;
  }

  const success = globalShortcut.register(WINDOWS_STEALTH_SHORTCUT, () => {
    toggleWindowVisibilityAndNotifications();
  });

  if (!success) {
    console.warn(`WWFlex failed to register ${WINDOWS_STEALTH_SHORTCUT} hotkey.`);
  }
}

app.whenReady().then(async () => {
  strings = resolveStrings();
  app.setName(strings.appName);

  if (process.platform === 'darwin' && typeof app.setAboutPanelOptions === 'function') {
    app.setAboutPanelOptions({
      applicationName: strings.appName,
      applicationVersion: APP_VERSION,
      credits: strings.aboutDialogText,
      version: APP_VERSION,
    });
  }

  createAppMenu();

  if (isWindows) {
    registerWindowsHotkey();
  }

  const cookiesPath = await ensureStorageDirectory();
  if (!cookiesPath) {
    return;
  }

  createWindow();
  setupShutdownHandler(cookiesPath);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('will-quit', () => {
  if (isWindows) {
    globalShortcut.unregister(WINDOWS_STEALTH_SHORTCUT);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
