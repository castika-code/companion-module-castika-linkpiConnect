// The transport to a LinkPi encoder. LPH is HTTP with Digest authentication plus a
// login step: a first 401 carries a Digest challenge, lph_login then returns
// three hash values, and every later call carries the Digest Authorization and
// those three values as headers. The encoder can be set to a looser auth mode, in
// which case the extra material is simply ignored.
const crypto = require('crypto')
const { redact } = require('./util.js')

const DEFAULT_TIMEOUT_MS = 6000

// After the encoder refuses a login (wrong password) or drops the session it just
// gave, wait before the next try instead of trying every poll: 15 s, doubling on each
// refusal in a row up to 2 min. An encoder that does not answer at all (off, rebooting)
// is tried again after a few seconds, so it is back as soon as it is up.
const LOGIN_RETRY_MS = 15000
const LOGIN_RETRY_MAX_MS = 120000
const LOGIN_RETRY_NET_MS = 3000
// A session that lapses again this soon after a login is being ended by something
// (another login with the same user, say); logging in again would only feed it.
const LOGIN_MIN_GAP_MS = 10000

// The three values lph_login returns and the header names they are sent back as.
// The manual says "add the three HASH values to the request header" without
// naming them; the login response keys are used as the header names, which the
// capture session confirms.
const HASH_KEYS = ['L-HASH', 'P-HASH', 'H-HASH']

function md5(text) {
	return crypto.createHash('md5').update(text).digest('hex')
}

/** Mark an error as the encoder's own answer (it does not offer this), not a lost one. */
function said(e, answered = true) {
	e.answered = answered
	return e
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
		this.inflight = new Set() // the requests out, so block() can end them
		this.setConfig(config)
		this.cookie = null
		this.hashes = null
		this.nc = 0
	}

	/** Address and login as one string, to tell whether a saved form changed them. */
	static identity(config) {
		return `${(config.host || '').trim()}|${config.username || 'admin'}|${config.password || 'admin'}`
	}

	setConfig(config) {
		this.blocked = null
		this.host = (config.host || '').trim()
		this.user = config.username || 'admin'
		this.pass = config.password || 'admin'
		this.timeoutMs = Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS
		this.base = `http://${this.host}`
		this.forget()
	}

	/**
	 * The address or login is about to change: end every request still out and refuse
	 * new ones until setConfig, so nothing read from one encoder is written to another.
	 */
	block() {
		this.blocked = new Error('connection settings changed')
		for (const c of this.inflight) c.abort(this.blocked)
		this.inflight.clear()
	}

	reset() {
		this.challenge = null
		this.cookie = null
		this.hashes = null
		this.nc = 0
		this.forget()
	}

	/** Drop all login bookkeeping; a login still out for the old settings is ignored. */
	forget() {
		this.loginRetryAt = 0
		this.loginFailures = 0
		this.lastLoginAt = 0
		this.loggingIn = null
		this.gen = (this.gen || 0) + 1
	}

	/** The error for an encoder that takes the login but drops the session. */
	dropped() {
		const e = new Error('LinkPi drops the login session — reboot the LinkPi')
		e.sessionRefused = true
		e.refused = true
		return e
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
		if (!res.ok) {
			res.body?.cancel().catch(() => {})
			throw said(new Error(`RPC ${method}: HTTP ${res.status}`), res.status === 404)
		}
		const j = await res.json()
		if (j.error) throw said(new Error(`RPC ${method}: ${j.error.message || 'error'}`))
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

	/** The slot geometry of the layouts; [] when this LinkPi has no such file. */
	shapes() {
		return this.file('/config/defLays.json').catch((e) => {
			if (/: HTTP 4\d\d$/.test(e?.message) || e instanceof SyntaxError) return []
			throw e
		})
	}

	fetchOnce(url, init) {
		// An empty host would make http:///link/... parse as a host named "link".
		if (!this.host) return Promise.reject(new Error('no LinkPi IP address set'))
		if (this.blocked) return Promise.reject(this.blocked)
		// The time limit covers reading the body too, so it is not cleared on the answer.
		const c = new AbortController()
		this.inflight.add(c)
		setTimeout(() => {
			this.inflight.delete(c)
			c.abort(new Error(`no answer within ${Math.round(this.timeoutMs / 1000)} s`))
		}, this.timeoutMs).unref?.()
		return fetch(url, { ...init, signal: c.signal }).catch((e) => {
			// An address that cannot be parsed is quoted in the error, login hash and all.
			throw /passwd=/.test(e?.message) ? new Error(redact(e.message)) : e
		})
	}

	/** The encoder stopped answering altogether (rebooting): next login try in a few seconds. */
	retrySoon() {
		this.loginFailures = 0
		this.lastLoginAt = 0
		this.loginRetryAt = Math.min(this.loginRetryAt, Date.now() + LOGIN_RETRY_NET_MS)
	}

	/**
	 * Someone wants a push stopped: that must not wait out a login hold. The next call
	 * may log in at once; if that fails too, the hold carries on from where it was.
	 */
	urgent() {
		this.loginRetryAt = 0
		this.lastLoginAt = 0
	}

	/** While logins are held and there is no session, the error every call would get. */
	held() {
		return !this.hashes && Date.now() < this.loginRetryAt ? this.loginError : null
	}

	/** One request, answering a Digest challenge if one comes back. */
	async raw(method, path, { query, body } = {}) {
		const logins = this.logins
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
				res.body?.cancel().catch(() => {})
				res = await this.fetchOnce(url, init)
			}
		}
		const sc = res.headers.get('set-cookie')
		// Not from a request sent before the latest login: its session is gone.
		if (sc && logins === this.logins) this.cookie = sc.split(';')[0]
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
		if (this.loggingIn) return this.loggingIn
		if (this.closed) return Promise.reject(new Error('connection closed'))
		if (Date.now() < this.loginRetryAt) return Promise.reject(this.loginError)
		if (this.lastLoginAt && Date.now() - this.lastLoginAt < LOGIN_MIN_GAP_MS) {
			// The session lapsed again right after a login: the same as a dropped one.
			const e = this.dropped()
			this.hashes = null
			this.holdLogins(e)
			return Promise.reject(e)
		}
		const gen = this.gen
		const run = this.loginOnce(gen)
			.catch((e) => {
				if (gen === this.gen) this.holdLogins(e)
				throw e
			})
			.finally(() => {
				if (this.loggingIn === run) this.loggingIn = null
			})
		this.loggingIn = run
		return run
	}

	/** No new login for a while; calls meanwhile fail with the same error. */
	holdLogins(e) {
		// Requests that fail together count once.
		if (Date.now() < this.loginRetryAt) return
		this.loginError = e
		if (!e || !e.refused) {
			this.loginRetryAt = Date.now() + LOGIN_RETRY_NET_MS
			return
		}
		this.loginFailures = (this.loginFailures || 0) + 1
		const wait = Math.min(LOGIN_RETRY_MS * 2 ** (this.loginFailures - 1), LOGIN_RETRY_MAX_MS)
		this.loginRetryAt = Date.now() + wait
	}

	async loginOnce(gen = this.gen) {
		this.logins = (this.logins || 0) + 1
		this.cookie = null
		this.hashes = null
		const r = await this.raw('GET', '/link/user/lph_login', {
			query: { username: this.user, passwd: md5(this.pass) },
		})
		// The form was saved while this was out: its answer is for the old settings.
		if (gen !== this.gen) throw Object.assign(new Error('login settings changed'), { superseded: true })
		if (r.json && r.json.status === 'success' && r.json.data) {
			this.hashes = r.json.data
			this.lastLoginAt = Date.now()
			// Newer firmware also hands back the session cookie to send with every call.
			const c = this.hashes.Cookie
			if (typeof c === 'string' && c) this.cookie = c.split(';')[0]
			this.session = (this.session || 0) + 1
			return
		}
		const e = new Error((r.json && r.json.msg) || `login failed (${r.httpStatus})`)
		// Refused only when the encoder said so (wrong user or password). Anything else,
		// such as an HTML error page while it boots, is tried again in a few seconds.
		e.refused = (!!r.json && r.json.status !== 'success') || r.httpStatus === 401 || r.httpStatus === 403
		throw e
	}

	async logout() {
		this.closed = true // the module is going away: no new login after this
		try {
			await this.raw('GET', '/link/user/lph_logout')
		} catch {
			// nothing to do on the way out
		}
		this.reset()
	}

	/** A call that logs in if needed and retries once on a lapsed session. */
	async call(method, path, opts) {
		const base = this.base
		const login = () =>
			this.login().catch((e) => {
				// The form was saved while logging in: for the same encoder, once more, so a
				// STOP that was waiting for it is not lost.
				if (e?.superseded && base === this.base) return this.login()
				throw e
			})
		if (!this.hashes) await login()
		const session = this.session
		let r = await this.raw(method, path, opts)
		const lapsed = (x) => x.httpStatus === 401 || (x.json && x.json.status === 'error' && /login|登录/i.test(x.json.msg || ''))
		if (lapsed(r)) {
			// Log in again only if no other request already did since this one went out.
			if (this.session === session || !this.hashes) await login()
			r = await this.raw(method, path, opts)
			// Refused again straight after a fresh login: the encoder takes the login but
			// cannot keep the session. Seen when it ran out of memory; a reboot cures it.
			if (lapsed(r)) {
				const e = this.dropped()
				this.hashes = null
				this.holdLogins(e)
				throw e
			}
		}
		if (!r.json) throw said(new Error(`no answer from ${path} (${r.httpStatus})`), r.httpStatus === 404)
		if (r.json.status !== 'success') throw said(new Error(r.json.msg || `error from ${path}`))
		this.loginFailures = 0 // the session works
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
