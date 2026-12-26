// Small shared helpers.

function pad2(n) {
	return String(n).padStart(2, '0')
}

/** Milliseconds as HH:MM:SS. */
function hhmmss(ms) {
	const s = Math.max(0, Math.floor(ms / 1000))
	return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`
}

/** An input's mode as e.g. 1920x1080p50, or a word when there is none. */
function resolution(vi) {
	if (!vi || !vi.avalible) return 'no signal'
	const scan = vi.interlace ? 'i' : 'p'
	return `${vi.width}x${vi.height}${scan}${vi.framerate}`
}

/** The label a source id carries in a table, or the id itself if unknown. */
function labelFor(id, table) {
	const hit = table.find((s) => String(s.id) === String(id))
	return hit ? hit.label : String(id)
}

/**
 * The transport a net input pulls from, read from its source path. The encoder
 * reports every network input as type "net" regardless of protocol, so the
 * scheme of the configured path is the only hint of what it actually carries
 * (rtsp, rtmp, srt, udp, http). An NDI source is picked in the encoder UI and has no
 * URL scheme, so a scheme-less path is reported as empty, not guessed.
 */
function netProtocol(path) {
	if (!path) return ''
	const m = /^([a-z0-9]+):\/\//i.exec(String(path).trim())
	return m ? m[1].toLowerCase() : ''
}

/** user:password@ in an address, taken out of it: { url, login }. */
function splitLogin(address) {
	const s = String(address || '').trim()
	// The second form: a password with a raw / ? or # in it (what follows the colon is
	// then no port number).
	const m = s.match(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@(.*)$/i) || s.match(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#@:[]+:(?!\d*[/?#])[^@]*)@(.*)$/i)
	return m ? { url: m[1] + m[3], login: m[2] } : { url: s, login: '' }
}

/**
 * A push address as { url, key, login }: the last path part (with any query) is the
 * stream key, token or id; the login is a user:password@ before the server. Both go to
 * secret fields. joinAddress puts the parts back together exactly as they were.
 */
function splitAddress(path) {
	const { url, login } = splitLogin(path)
	return { ...splitKey(url), login }
}

function splitKey(s) {
	const m = s.match(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)([^?]*)(\?.*)?$/i)
	if (!m) return { url: s, key: '' }
	const [, server, before, query = ''] = m
	// WHIP style (…/whip/?app=live&stream=key): the query alone is the key.
	if (query && before.endsWith('/') && (before === '/' || /^https?:/i.test(server))) return { url: server + before, key: query }
	const p = before.match(/^(.*?)\/(\/*[^/]+\/*)$/)
	if (p) return { url: server + p[1], key: p[2] + query }
	return { url: server + before, key: query }
}

function joinAddress(url, key, login) {
	const l = String(login || '').trim()
	const u = String(url || '').trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)/i, (m) => (l ? m + l + '@' : m))
	const k = String(key || '').trim()
	if (!k) return u
	// A key that is a query (SRT ?streamid=…) follows the server directly.
	return k.startsWith('?') ? u + k : u.replace(/\/+$/, '') + '/' + k
}

/** An error text without the login's password hash. */
function redact(text) {
	return String(text).replace(/passwd=[^&\s"']*/g, 'passwd=***')
}

module.exports = { hhmmss, resolution, labelFor, netProtocol, splitLogin, splitAddress, joinAddress, redact }
