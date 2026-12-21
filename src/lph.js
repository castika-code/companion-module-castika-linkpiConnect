// The transport to a LinkPi encoder. LPH is HTTP with Digest authentication plus a
// login step: a first 401 carries a Digest challenge, lph_login then returns
// three hash values, and every later call carries the Digest Authorization and
// those three values as headers. The encoder can be set to a looser auth mode, in
// which case the extra material is simply ignored.
const crypto = require('crypto')

const DEFAULT_TIMEOUT_MS = 6000

// The three values lph_login returns and the header names they are sent back as.
// The manual says "add the three HASH values to the request header" without
// naming them; the login response keys are used as the header names, which the
// capture session confirms.
const HASH_KEYS = ['L-HASH', 'P-HASH', 'H-HASH']

function md5(text) {
	return crypto.createHash('md5').update(text).digest('hex')
}

/** A WWW-Authenticate: Digest header split into its fields. */
function parseChallenge(header) {
	const out = {}
	const body = header.replace(/^Digest\s+/i, '')
	const re = /(\w+)=(?:"([^"]*)"|([^\s,]*))/g
	let m
	while ((m = re.exec(body))) out[m[1]] = m[2] !== undefined ? m[2] : m[3]
	return out
}

class Lph {
	constructor(config) {
		this.setConfig(config)
		this.cookie = null
		this.hashes = null
		this.nc = 0
	}

	setConfig(config) {
		this.host = (config.host || '').trim()
		this.user = config.username || 'admin'
		this.pass = config.password ?? 'admin'
		this.timeoutMs = Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS
		this.base = `http://${this.host}`
	}

	reset() {
		this.cookie = null
		this.hashes = null
		this.nc = 0
	}

	/** Authorization value for one method+uri against a parsed Digest challenge. */
	digestHeader(method, uri, ch) {
		const realm = ch.realm || 'lph_http'
		const nonce = ch.nonce || ''
		const qop = ch.qop || 'auth'
		const cnonce = crypto.randomBytes(8).toString('hex')
		this.nc += 1
		const nc = this.nc.toString(16).padStart(8, '0')
		const ha1 = md5(`${this.user}:${realm}:${this.pass}`)
		const ha2 = md5(`${method}:${uri}`)
		const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
		let h = `Digest username="${this.user}", realm="${realm}", nonce="${nonce}", uri="${uri}", qop=${qop}, nc=${nc}, cnonce="${cnonce}", response="${response}"`
		if (ch.opaque !== undefined) h += `, opaque="${ch.opaque}"`
		return h
	}

	/**
	 * The encoder web page's own JSON-RPC endpoint (/RPC), which carries what the LPH
	 * API does not, such as the audio levels.
	 */
	async rpc(method, params = []) {
		const res = await this.fetchOnce(this.base + '/RPC', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
		})
		if (!res.ok) throw new Error(`RPC ${method}: HTTP ${res.status}`)
		const j = await res.json()
		if (j.error) throw new Error(`RPC ${method}: ${j.error.message || 'error'}`)
		return j.result
	}

	/** A file's raw bytes, such as an input's preview snapshot. */
	async bytes(path) {
		const res = await this.fetchOnce(this.base + path, {})
		if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`)
		return Buffer.from(await res.arrayBuffer())
	}

	/** A static file the encoder's web page reads, such as its layout geometry. */
	async file(path) {
		const res = await this.fetchOnce(this.base + path, {})
		if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`)
		return res.json()
	}

	fetchOnce(url, init) {
		return fetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) })
	}

	/** One request, answering a Digest challenge if one comes back. */
	async raw(method, path, { query, body } = {}) {
		const uri = path + (query ? '?' + new URLSearchParams(query).toString() : '')
		const url = this.base + uri
		const headers = {}
		if (this.cookie) headers['Cookie'] = this.cookie
		if (this.hashes) for (const k of HASH_KEYS) if (this.hashes[k]) headers[k] = this.hashes[k]
		// Newer firmware answers a call without Digest with "please login first"
		// rather than a fresh challenge, so the last challenge is answered up front.
		if (this.challenge) headers['Authorization'] = this.digestHeader(method, uri, this.challenge)
		const init = { method, headers }
		if (body !== undefined) {
			headers['Content-Type'] = 'application/json'
			init.body = JSON.stringify(body)
		}

		let res = await this.fetchOnce(url, init)
		if (res.status === 401) {
			const wa = res.headers.get('www-authenticate')
			if (wa && /digest/i.test(wa)) {
				this.challenge = parseChallenge(wa)
				headers['Authorization'] = this.digestHeader(method, uri, this.challenge)
				res = await this.fetchOnce(url, init)
			}
		}
		const sc = res.headers.get('set-cookie')
		if (sc) this.cookie = sc.split(';')[0]
		let json = null
		try {
			json = await res.json()
		} catch {
			json = null
		}
		return { httpStatus: res.status, json }
	}

	/**
	 * Log in. Only one login runs at a time: requests that go out together share
	 * it, since each new login can end the session the others were given.
	 */
	login() {
		if (!this.loggingIn) this.loggingIn = this.loginOnce().finally(() => (this.loggingIn = null))
		return this.loggingIn
	}

	async loginOnce() {
		this.cookie = null
		this.hashes = null
		const r = await this.raw('GET', '/link/user/lph_login', {
			query: { username: this.user, passwd: md5(this.pass) },
		})
		if (r.json && r.json.status === 'success' && r.json.data) {
			this.hashes = r.json.data
			// Newer firmware also hands back the session cookie to send with every call.
			const c = this.hashes.Cookie
			if (typeof c === 'string' && c) this.cookie = c.split(';')[0]
			this.session = (this.session || 0) + 1
			return
		}
		throw new Error((r.json && r.json.msg) || `login failed (${r.httpStatus})`)
	}

	async logout() {
		try {
			await this.raw('GET', '/link/user/lph_logout')
		} catch {
			// nothing to do on the way out
		}
		this.reset()
	}

	/** A call that logs in if needed and retries once on a lapsed session. */
	async call(method, path, opts) {
		if (!this.hashes) await this.login()
		const session = this.session
		let r = await this.raw(method, path, opts)
		const lapsed = (x) => x.httpStatus === 401 || (x.json && x.json.status === 'error' && /login/i.test(x.json.msg || ''))
		if (lapsed(r)) {
			// Log in again only if no other request already did since this one went out.
			if (this.session === session || !this.hashes) await this.login()
			r = await this.raw(method, path, opts)
			// Refused again straight after a fresh login: the encoder takes the login but
			// cannot keep the session. Seen when it ran out of memory; a reboot cures it.
			if (lapsed(r)) {
				const e = new Error('LinkPi drops the login session — reboot the LinkPi')
				e.sessionRefused = true
				throw e
			}
		}
		if (!r.json) throw new Error(`no answer from ${path} (${r.httpStatus})`)
		if (r.json.status !== 'success') throw new Error(r.json.msg || `error from ${path}`)
		return r.json.data
	}

	get(path, query) {
		return this.call('GET', path, { query })
	}

	post(path, body) {
		return this.call('POST', path, { body })
	}
}

module.exports = { Lph, md5, HASH_KEYS }
