const fs = require('fs')
const path = require('path')
const { protocol } = require('electron')

/**
 * Registers custom schemes as privileged before app is ready.
 * Required by Electron: registerSchemesAsPrivileged must be called at module
 * top-level (before app ready) so the renderer recognizes the schemes.
 *
 * Schemes:
 *   app://<host>/<path>   -> app/<path> or app/<host>/<path>   (engine client code)
 *   node://<host>/<path>  -> node_modules/<host>/<path>  (third-party modules)
 */
function registerSchemes() {
	protocol.registerSchemesAsPrivileged([
		{
			scheme: 'app',
			privileges: {
				standard: true,
				secure: true,
				supportFetchAPI: true,
				corsEnabled: true,
			},
		},
		{
			scheme: 'node',
			privileges: {
				standard: true,
				secure: true,
				supportFetchAPI: true,
				corsEnabled: true,
			},
		},
	])
}

/**
 * Registers file protocol handlers for app:// and node:// schemes.
 * Must be called inside app.whenReady() (after app is ready) because it
 * requires access to session.defaultSession.
 */
function registerFileProtocols() {
	const handleFileProtocol = (request, callback) => {
		try {
			const requestUrl = new URL(request.url)
			const relativePath = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, '')
			const scheme = requestUrl.protocol.replace(':', '')
			let filePath

			// Restrict to known schemes to prevent path traversal outside allowed roots.
			if (scheme !== 'app' && scheme !== 'node') {
				console.error('[protocol] Rejected unknown scheme:', scheme)
				callback({ path: '' })
				return
			}

			// Reject path traversal (.. segments) for safety.
			if (relativePath.includes('..')) {
				console.error('[protocol] Rejected path traversal:', relativePath)
				callback({ path: '' })
				return
			}

			if (scheme === 'node') {
				filePath = path.join(__dirname, '..', '..', 'node_modules', requestUrl.host || '', relativePath)
			} else {
				// For app://, try pathname-first (app/<pathname>), then host+pathname (app/<host>/<pathname>)
				// This handles both direct URLs and resolved relative URLs (.. navigation).
				const candidates = [
					path.join(__dirname, '..', relativePath),
					path.join(__dirname, '..', requestUrl.host || '', relativePath),
				]
				filePath = candidates[0]
				for (const candidate of candidates) {
					try {
						if (fs.existsSync(candidate)) {
							filePath = candidate
							break
						}
					} catch { /* ignore */ }
				}
			}

			callback({ path: filePath })
		} catch (error) {
			console.error('[protocol] Error:', request.url, error.message)
			callback({ path: '' })
		}
	}

	//! registerFileProtocol is depricated, replace later with protocol.handle + net.fetch or whatitwants.
	protocol.registerFileProtocol('app', handleFileProtocol)
	protocol.registerFileProtocol('node', handleFileProtocol)
}

module.exports = {
	registerSchemes,
	registerFileProtocols,
}
