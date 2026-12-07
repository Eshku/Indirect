const path = require('path')

const { app, BrowserWindow, screen, ipcMain, session } = require('electron')

if (process.env.NODE_ENV === 'development') {
	const clientWatcher = require('./hmr/client-watcher.js')
	clientWatcher.init(BrowserWindow)
}

const {
	initPaths,
	initAppInfo,
	initDevTools,
	initUserDataDirectory,
	initFileSystem,
	initPrefabAPI,
	initComponentAPI,
	initSystemAPI,
	initManagerAPI,
	initKernelAPI,
} = require('./electron/API')

const { registerSchemes, registerFileProtocols } = require('./electron/protocol')

const { initElectronConfig } = require('./electronConfig')

initUserDataDirectory()

// In this file, __dirname is the application root (the 'app/' directory)
// Pass it to any API initializers that need it.
initPaths(ipcMain, __dirname)
initAppInfo(ipcMain)
initFileSystem(ipcMain)
initPrefabAPI(ipcMain, __dirname)
initComponentAPI(ipcMain, __dirname)
initSystemAPI(ipcMain, __dirname)
initManagerAPI(ipcMain, __dirname)
initKernelAPI(ipcMain, __dirname)

initElectronConfig()

// Register custom schemes before app is ready (required by Electron).
registerSchemes()

let mainWindow

/**
 * Creates and configures the main application window.
 */
function createMainWindow() {
	const primaryDisplay = screen.getPrimaryDisplay()
	const { width, height } = primaryDisplay.size

	mainWindow = new BrowserWindow({
		width: width,
		height: height,
		webPreferences: {
			contextIsolation: true,
			preload: path.join(__dirname, 'electron', 'preload.js'),
			nodeIntegration: false,
			backgroundThrottling: false,
		},
		frame: false,
		autoHideMenuBar: true,
		show: false,
	})

	mainWindow.loadURL('app://client/index.html')

	mainWindow.once('ready-to-show', () => {
		mainWindow.show()
		mainWindow.setResizable(false)

		/* 		if (process.env.NODE_ENV === 'development') { */
		mainWindow.webContents.openDevTools()
		/* } */

		// Setup IPC handlers that require mainWindow
		initDevTools(ipcMain, mainWindow)
	})
}

app.whenReady().then(() => {
	registerFileProtocols()

	// Enable SharedArrayBuffer support via cross-origin isolation.
	// The app:// protocol is registered as secure/standard, so COOP/COEP headers
	// set here now apply to renderer responses (unlike file:// where they were ignored).
	session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
		callback({
			responseHeaders: {
				...details.responseHeaders,
				'Cross-Origin-Opener-Policy': 'same-origin',
				'Cross-Origin-Embedder-Policy': 'require-corp',
				'Cache-Control': 'no-cache, no-store, must-revalidate',
				Pragma: 'no-cache',
				Expires: '0',
			},
		})
	})
	createMainWindow()
})

app.on('window-all-closed', () => {
	app.quit()
})
