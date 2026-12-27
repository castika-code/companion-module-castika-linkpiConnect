// The instance class. It builds the transport, the state cache and the poll loops,
// then wires the dynamic actions, feedbacks, variables and presets.
// The single state object is the hub: the poll writes it, the variables and
// feedbacks read it, the actions read it for their choices and write to the encoder
// through the transport.
const { InstanceBase, InstanceStatus } = require('@companion-module/base')
const { Lph, md5 } = require('./lph.js')
const { State } = require('./state.js')
const { Poll } = require('./poll.js')
const { Blink } = require('./blink.js')
const { AudioFollow } = require('./audio.js')
const { Meter } = require('./meter.js')
const { P } = require('./api.js')
const { hhmmss, splitLogin, splitAddress, joinAddress, redact } = require('./util.js')
const { getConfigFields, missingDefaults, TARGET_SLOTS, protocolToBox } = require('./config.js')
const { defineVariables, updateVariables } = require('./variables.js')
const { getActions } = require('./actions.js')
const { getFeedbacks } = require('./feedbacks.js')
const { getPresets } = require('./presets.js')
const { Prepared } = require('./prepared.js')
const UpgradeScripts = require('./upgrades.js')

// LinkPi memory at which a reboot is called for. Logins were already refused at
// 79% once, so the warning comes before that.
const REBOOT_MEM = 75

class LinkpiConnectInstance extends InstanceBase {
	async init(config, isFirstInit, secrets) {
		this.applyConfig(config, secrets)
		this.hideLogins()

		const fill = missingDefaults(config)
		// A Settings sync runs once, right after the save that picked it. One left over from
		// a save while the connection was off must not go off at some later save.
		const leftover = this.config.sync && this.config.sync !== 'none'
		if (Object.keys(fill).length || leftover) {
			Object.assign(this.config, fill)
			if (leftover) {
				this.config.sync = 'none'
				this.log('info', 'A Settings sync picked while the connection was off was not run: pick it again if it is still wanted')
			}
			this.persistConfig()
		}

		this.state = new State()
		this.lph = new Lph(this.config)
		this.state.deviceIp = this.lph.host
		this.poll = new Poll(this)
		this.blink = new Blink(this)
		this.audio = new AudioFollow(this)
		this.meter = new Meter(this)
		this.prepared = new Prepared(this)
		this.lastCounts = ''

		this.encoderKnown = false
		this.updateStatus(InstanceStatus.Connecting)
		this.publishDefinitions()
		this.blink.start()
		// Not waited for: Companion stops a module whose start takes over 10 s, and an
		// encoder that hangs can take longer to answer. The buttons work meanwhile.
		this.connecting = this.connect()
	}

	applyConfig(config, secrets) {
		// Secret-text fields (password and the per-target stream keys) arrive in
		// `secrets`, not `config`, and are absent when the form was saved without
		// retyping them, so fall back to the value already held.
		const prev = this.config || {}
		this.config = { ...config }
		// Kept by the module itself (audio modes, prepared layout, whose they are). A form that was
		// open while they changed would send its old copy back on Save.
		this.staleForm = false
		for (const k of ['audio_modes', 'prepared_layout', 'encoder_id']) {
			if (prev[k] === undefined) continue
			if (JSON.stringify(prev[k]) !== JSON.stringify(this.config[k])) this.staleForm = true
			this.config[k] = prev[k]
		}
		this.config.password = secrets?.password ?? prev.password ?? ''
		for (let i = 1; i <= TARGET_SLOTS; i++) {
			for (const k of [`target_${i}_key`, `target_${i}_login`]) this.config[k] = secrets?.[k] ?? prev[k] ?? ''
		}
		this.enableMix = this.config.enableMix !== false
	}

	/**
	 * An address typed or saved with user:password@ in it: that part goes to the
	 * target's secret Login field, so it never stays in the readable URL field.
	 */
	hideLogins() {
		let moved = false
		for (let i = 1; i <= TARGET_SLOTS; i++) {
			const { url, login } = splitLogin(this.config[`target_${i}_url`])
			if (!login) continue
			this.config[`target_${i}_url`] = url
			this.config[`target_${i}_login`] = login
			moved = true
		}
		if (moved) this.persistConfig({ withSecrets: true })
	}

	/**
	 * The Settings sync picked in the form, run once after a save and set back to
	 * NONE. Nothing else copies targets between the form and the LinkPi, so an encoder
	 * reset or a change made on the encoder is never overwritten unasked.
	 */
	async runSync() {
		const dir = this.config.sync
		if (dir !== 'to_linkpi' && dir !== 'to_companion') return
		this.config.sync = 'none'
		const what = dir === 'to_linkpi' ? 'SYNC TO LINKPI' : 'SYNC TO COMPANION'
		const asked = this.connectId // before it waits its turn: a Save meanwhile wins
		let withSecrets = false
		try {
			if (!this.state.reachable) throw new Error('the LinkPi is not connected')
			if (dir === 'to_linkpi') await this.serial(() => this.exportToBox(), { queue: 'all' })
			else {
				await this.serial(() => this.importFromBox(asked), { queue: 'all' })
				withSecrets = true
			}
			this.log('info', `${what} done`)
		} catch (e) {
			this.log('warn', `${what} failed: ${e.message}`)
		}
		this.persistConfig({ withSecrets })
		this.publishDefinitions()
	}

	/**
	 * SYNC TO LINKPI: write targets 1-10 of the form into the LinkPi's Push list
	 * slots 1-10 (name, protocol, address + key, source), every one off air, and
	 * switch off any slot past 10. Refused while the LinkPi is pushing, since a
	 * changed address or source would drop a target on air.
	 */
	async exportToBox() {
		const conf = await this.lph.get(P.pushConf)
		if (!conf || !Array.isArray(conf.url)) throw new Error('the LinkPi gave no Push list')
		// The Mix's channel id, for targets that follow the Cut.
		let mixId = this.state.mixId
		if (mixId == null) {
			const enc = await this.lph.get(P.enc).catch(() => null)
			if (enc) this.state.applyChannels(enc)
			mixId = this.state.mixId
		}
		const live = await this.lph
			.get(P.pushState)
			.then((s) => !!s?.pushing)
			.catch(() => true)
		// Also when it was started a moment ago and the LinkPi has not said so yet.
		if (live || this.state.startSettling()) throw new Error('the LinkPi is pushing; stop the broadcast first')
		// An empty form would blank every address and key on the LinkPi.
		let filled = 0
		for (let i = 0; i < TARGET_SLOTS; i++) if (String(this.config[`target_${i + 1}_url`] || '').trim()) filled++
		if (!filled) throw new Error('no target in the form has an address, so nothing was sent (use SYNC TO COMPANION to read the LinkPi first)')
		let changed = false
		const set = (t, k, v) => {
			if (t[k] !== v) {
				t[k] = v
				changed = true
			}
		}
		// Pre-occupy: Companion owns the encoder's push slots 1..TARGET_SLOTS. Create
		// any the encoder is missing so every form target has a slot to write to.
		while (conf.url.length < TARGET_SLOTS) {
			conf.url.push({ des: '[Companion] #' + (conf.url.length + 1), enable: false, flvflags: '', path: '', srcA: 0, srcV: 0, stream: 'main', type: 'normal' })
			changed = true
		}
		for (let i = 0; i < conf.url.length; i++) {
			const t = conf.url[i]
			if (i >= TARGET_SLOTS) {
				// Any encoder target past slot 10 is forced off, so "Start all" never
				// sends anywhere the form does not manage.
				set(t, 'enable', false)
				continue
			}
			set(t, 'des', '[Companion] ' + (this.targetName(i) || '#' + (i + 1)))
			const proto = protocolToBox(this.config[`target_${i + 1}_protocol`])
			set(t, 'type', proto.type)
			set(t, 'flvflags', proto.flvflags)
			const url = String(this.config[`target_${i + 1}_url`] || '').trim()
			if (!url) {
				// Reserved but empty: claim the slot as an off, address-less target.
				set(t, 'path', '')
				set(t, 'enable', false)
				continue
			}
			const key = String(this.config[`target_${i + 1}_key`] || '').trim()
			const login = String(this.config[`target_${i + 1}_login`] || '').trim()
			const old = splitAddress(t.path)
			if (((!key && old.key) || (!login && old.login)) && old.url.replace(/\/+$/, '') === url.replace(/\/+$/, '')) {
				// The same server, and only the LinkPi has the key (a form restored from an
				// export comes without its secret fields): never wipe it.
				this.log('info', `${this.targetLabel(i)}: no ${!key && old.key ? 'Stream key' : 'Login'} in the form, so the one on the LinkPi is kept`)
				set(t, 'path', joinAddress(url, key || old.key, login || old.login))
			} else set(t, 'path', joinAddress(url, key, login))
			// Source: the Mix (follows the Cut) or one input, picture and sound alike.
			const want = String(this.config[`target_${i + 1}_source`] || 'keep')
			const src = want === 'mix' ? mixId : want === 'keep' ? null : Number(want)
			if (src != null && Number.isFinite(src)) {
				set(t, 'srcV', src)
				set(t, 'srcA', src)
				const ch = this.state.channelById(src)
				if (src !== mixId && ch && (ch.enable === false || ch.vcodec === 'close'))
					this.log('warn', `${this.targetLabel(i)} sends ${ch.name}, which the LinkPi does not encode: switch its encoding on on the LinkPi`)
			}
			// Going on air is the buttons' business: every target lands off air.
			set(t, 'enable', false)
		}
		// Follow Cut sends the Mix, which the LinkPi only encodes while its Mix
		// channel is switched on.
		const follows = conf.url.slice(0, TARGET_SLOTS).some((t, i) => this.config[`target_${i + 1}_enable`] && mixId != null && Number(t.srcV) === mixId)
		// Follow Cut needs the Mix encoded: switch the Mix channel on when it is off.
		if (follows && this.state.mixEnabled === false) {
			await this.lph.post(P.setEnc, [{ id: mixId, enable: true }])
			this.state.mixEnabled = true
			this.log('info', 'Mix channel switched on, for the targets that follow the Cut')
		}
		if (changed) {
			await this.lph.post(P.setPush, conf)
			// Nothing left on air: end the push rather than leave it running empty.
			if (!conf.url.some((u) => u.enable)) await this.lph.get(P.stop).catch(() => {})
		}
	}

	/**
	 * SYNC TO COMPANION: read the LinkPi's Push list slots 1-10 into targets 1-10
	 * of the form, replacing them. An RTMP address is split into server and key at
	 * its last path part, so the key goes to the secret field; a target with an
	 * address is marked in use (on air is still the buttons' business).
	 */
	async importFromBox(asked = this.connectId) {
		const conf = await this.lph.get(P.pushConf)
		if (!conf || !Array.isArray(conf.url)) throw new Error('the LinkPi gave no Push list')
		const filled = conf.url.slice(0, TARGET_SLOTS).some((t) => String(t?.path || '').trim())
		if (!filled && Array.from({ length: TARGET_SLOTS }).some((_, i) => this.targetHasUrl(i)))
			throw new Error('the LinkPi has no target with an address, so the targets here are left as they are')
		const enc = await this.lph.get(P.enc).catch(() => null)
		if (enc) this.state.applyChannels(enc)
		// Saved again meanwhile: what was typed then is not written over, and the list may
		// be another encoder's.
		if (this.destroyed || asked !== this.connectId) throw new Error('the settings were saved again meanwhile; pick the sync once more')
		const mixId = this.state.mixId
		const known = new Set((this.state.channels || []).filter((c) => c.type !== 'mix').map((c) => Number(c.id)))
		let count = 0
		for (let i = 0; i < TARGET_SLOTS; i++) {
			const n = i + 1
			const t = conf.url[i] || {}
			const path = String(t.path || '').trim()
			const name = String(t.des || '')
				.replace(/^\[Companion\]\s*/, '')
				.trim()
			this.config[`target_${n}_name`] = /^#\d+$/.test(name) ? '' : name
			this.config[`target_${n}_protocol`] = t.type === 'webrtc' ? 'webrtc' : t.type === 'trtc' ? 'trtc' : t.flvflags === 'ext_header' ? 'rtmp_enhanced' : 'rtmp'
			// The last part of the path (with any query) is the key, token or stream id;
			// it goes to the secret field. SYNC TO LINKPI joins the two back as URL/key.
			const { url, key, login } = splitAddress(path)
			// A target switched off here stays off (locked); one new here is switched on.
			const locked = this.targetHasUrl(i) && !this.config[`target_${n}_enable`]
			this.config[`target_${n}_url`] = url
			this.config[`target_${n}_key`] = key
			this.config[`target_${n}_login`] = login
			this.config[`target_${n}_enable`] = !!path && !locked
			const sv = Number(t.srcV)
			const sa = Number(t.srcA)
			this.config[`target_${n}_source`] = !path || sv !== sa ? 'keep' : sv === mixId ? 'mix' : known.has(sv) ? String(sv) : 'keep'
			if (path) count++
		}
		const past = conf.url.slice(TARGET_SLOTS).filter((t) => String(t?.path || '').trim()).length
		this.log('info', `Read ${count} target(s) with an address from the LinkPi` + (past ? `; ${past} past slot 10 left out` : ''))
	}

	/** The Companion-only display name set in config for a target (0-based), if any. */
	targetName(i) {
		const n = String(this.config?.[`target_${i + 1}_name`] || '').trim()
		return n || null
	}

	/** A target's name for buttons and dropdowns. No space before the number, so it
	 * fits a small button on one line. */
	targetLabel(i) {
		return this.targetName(i) || `Target${i + 1}`
	}

	/** Whether the form gives this target somewhere to push to. */
	targetHasUrl(i) {
		return i < TARGET_SLOTS && !!String(this.config?.[`target_${i + 1}_url`] || '').trim()
	}

	/**
	 * Whether a target may go on air: switched to "use" in the form and given a URL.
	 * A target out of use is locked — no button may send it.
	 */
	targetInUse(i) {
		return this.targetHasUrl(i) && !!this.config?.[`target_${i + 1}_enable`]
	}

	/**
	 * Save a change the module made to its own config. The password and stream
	 * keys are held in memory alongside the rest but belong in secrets, so they are
	 * left out here — otherwise they would end up in the plain config and in
	 * exports.
	 */
	persistConfig({ withSecrets = false } = {}) {
		const plain = { ...this.config }
		delete plain.password
		for (let i = 1; i <= TARGET_SLOTS; i++) for (const k of ['key', 'login']) delete plain[`target_${i}_${k}`]
		if (!withSecrets) return this.saveConfig(plain)
		// Stream keys read from the LinkPi go to the secret fields, never the config.
		const secrets = { password: this.config.password }
		for (let i = 1; i <= TARGET_SLOTS; i++) for (const k of ['key', 'login']) secrets[`target_${i}_${k}`] = this.config[`target_${i}_${k}`] || ''
		this.saveConfig(plain, secrets)
	}

	/** Connect, start reading, then run a Settings sync if one was picked. */
	async connect({ login = true, sync = false } = {}) {
		try {
			// A Save that changes neither address nor login, with the LinkPi there: the reading
			// just goes on, so a slow answer to one of the first reads cannot freeze the buttons.
			const goesOn = !login && this.state.reachable
			if (!goesOn && !(await this.firstConnect({ login }))) return
			if (this.destroyed) return
			// Before the sync, which may wait for a write: the buttons must not stand still.
			this.poll.start()
			if (sync) await this.runSync()
		} catch (e) {
			this.log('error', redact('Connecting failed: ' + (e?.stack || e)))
			if (!this.destroyed) this.poll.start()
		}
	}

	/** The LinkPi is not there: say so in the status, the variables and the buttons. */
	notReachable(status, message) {
		this.state.reachable = false
		this.statusKey = null
		this.updateStatus(status, message)
		updateVariables(this, this.state, this.enableMix)
		if (this.feedbackIds && this.feedbackIds.length) this.checkFeedbacks(...this.feedbackIds)
	}

	/**
	 * The audio modes and the prepared layout belong to one encoder. An encoder that
	 * only got a new IP address keeps them; another one starts without. Told apart by
	 * the serial number (from the web page's RPC), of which only a short hash is kept.
	 */
	async checkEncoder() {
		if (this.checkingEncoder === this.lph.host) return
		const lph = this.lph
		const host = (this.checkingEncoder = lph.host)
		// An answer without a serial number is an answer; none at all is asked again.
		let silent = false
		const ask = (p) =>
			p.catch((e) => {
				if (!e?.answered) silent = true
				return null
			})
		const sn = String((await ask(lph.rpc('enc.getSN'))) || '').trim()
		const old = this.config.encoder_id || ''
		// The API's network settings name a MAC address, but may leave it empty (the
		// ENC1V3 on 5.4.0 does), so it is only the second choice. A stored id made from
		// one starts with "m": a serial number and a MAC are never compared.
		const byMac = old.startsWith('m')
		const net = sn.length >= 8 && !byMac ? null : await ask(lph.get(P.network))
		if (this.checkingEncoder === host) this.checkingEncoder = null
		if (this.destroyed || lph.blocked || host !== lph.host) return
		const mac = String(net?.mac || '').replace(/[^0-9a-f]/gi, '').toLowerCase()
		const snId = sn.length >= 8 ? md5('sn:' + sn).slice(0, 12) : ''
		const macId = mac.length === 12 ? 'm' + md5('mac:' + mac).slice(0, 12) : ''
		const now = byMac ? macId : snId // what can be held against the stored one
		// Not known is not another one: nothing is cleared. At an address that did not
		// change it is taken for the same. At a new one the modes wait for an answer: it may
		// still be starting up. After a minute (five if it does not answer at all, though
		// one was stored) it counts as another one.
		if (old ? !now : silent && !macId) {
			if (!this.addressChanged) this.encoderKnown = true
			const limit = old && silent ? 300000 : 60000
			if (!this.addressChanged || Date.now() - (this.askedSince ||= Date.now()) < limit) return
		}
		const same = old && now ? now === old : !this.addressChanged
		const id = snId || macId
		this.encoderKnown = true
		this.addressChanged = false
		const had = !same && (this.config.prepared_layout || (this.config.audio_modes && this.config.audio_modes !== '{}'))
		if (had) {
			this.config.prepared_layout = ''
			this.config.audio_modes = ''
			this.log('info', 'Another LinkPi: the audio modes and the prepared layout of the last one are cleared')
		}
		if (had || (id && id !== old)) {
			this.config.encoder_id = id
			this.persistConfig()
		}
	}

	/** Connect and read the basics. False when a newer save took over meanwhile. */
	async firstConnect({ login = true } = {}) {
		const id = (this.connectId = (this.connectId || 0) + 1)
		const over = () => this.destroyed || id !== this.connectId
		if (!this.lph.host) {
			this.notReachable(InstanceStatus.BadConfig, 'Enter the LinkPi IP address')
			return true
		}
		try {
			if (login) await this.lph.login()
			// One real read before saying the LinkPi is there. The input list and the
			// interfaces (HDMI/SDI) are among it, so input names, ids and slot values are right
			// from the first poll. Read together: one that hangs costs its 6 s only once.
			const writes = this.writes
			const optional = (p) => (this.enableMix ? p().catch(() => null) : null)
			// The slot geometry the encoder's web page draws its layouts from, for the layout
			// buttons' pictures. Not waited for long: without it they are plain text buttons,
			// and the poll asks again.
			let timer
			const shapesSoon = Promise.race([optional(() => this.lph.shapes()), new Promise((r) => (timer = setTimeout(() => r(null), 1500)))])
			const [vi, enc, first, deflay, shapes] = await Promise.all([
				this.lph.get(P.vi).catch(() => null),
				this.lph.get(P.enc),
				optional(() => this.lph.get(P.layout)),
				optional(() => this.lph.get(P.deflay)),
				shapesSoon,
			]).finally(() => clearTimeout(timer))
			let layout = first
			// A Cut pressed meanwhile: what was read before it is out of date.
			if (layout && this.writes !== writes) layout = await this.lph.get(P.layout).catch(() => null)
			if (over()) return false
			if (vi) this.state.applyVi(vi)
			if (enc) this.state.applyChannels(enc)
			// Again, now that there are inputs to match by order (firmware without chnId).
			if (vi) this.state.applyVi(vi)
			if (deflay) this.state.applyLayouts(deflay)
			// Never Ok over a layout from before the LinkPi went away.
			if (layout) this.state.applyLayout(layout)
			else this.state.forgetLayout()
			if (shapes) this.state.applyLayoutShapes(shapes)
			this.state.reachable = true
			this.state.forgetPush()
			this.state.sessionRefused = false
			this.publishDefinitions()
			this.setOk()
			if (!this.encoderKnown) this.checkEncoder()
		} catch (e) {
			if (over()) return false
			this.state.sessionRefused = !!e?.sessionRefused
			this.notReachable(InstanceStatus.ConnectionFailure, redact(e.message))
		}
		return true
	}

	async configUpdated(config, secrets) {
		this.poll.stop()
		const id = (this.connectId = (this.connectId || 0) + 1)
		this.applyConfig(config, secrets)
		this.hideLogins()
		// Companion has just stored the form's old copy of them. (A Settings sync saves after it ran.)
		if (this.staleForm && (this.config.sync || 'none') === 'none') this.persistConfig()
		const was = Lph.identity({ host: this.lph.host, username: this.lph.user, password: this.lph.pass })
		const changed = was !== Lph.identity(this.config)
		const newHost = this.lph.host !== String(this.config.host || '').trim()
		if (changed) {
			// Not Ok while it is unknown whether the new address or login works.
			this.statusKey = null
			this.updateStatus(InstanceStatus.Connecting)
		}
		// With only the login changed, writes under way (a STOP, say) carry on: they are
		// for this same encoder, and log in again as needed.
		if (newHost) {
			// A write under way has read its settings from the old encoder. End it before
			// the address changes, or it would save them, stream keys included, to the new.
			this.lph.block()
			await Promise.all(Object.values(this.chains || {}))
			if (this.destroyed || id !== this.connectId) return
		}
		this.lph.setConfig(this.config)
		if (newHost) this.addressId = (this.addressId || 0) + 1 // a PUSH still waiting gives up
		// An encoder short of memory refuses new logins while the session it already
		// holds keeps working, so saving the form must not throw that session away.
		// Log in again only when the address or the login itself changed.
		const keep = !!this.lph.hashes && !changed
		if (!keep) this.lph.reset()
		if (newHost) {
			// Maybe another encoder: nothing read from the old one holds here. Whether the
			// audio modes and prepared layout still do is settled once it answers.
			this.state.reset()
			this.blink?.track(this.state)
			this.encoderKnown = false
			this.addressChanged = true
			this.askedSince = 0
		}
		this.state.deviceIp = this.lph.host
		if (!this.enableMix) {
			this.meter.stopAll()
			// Not read while off: switched on again, it must not show what it was then.
			this.state.forgetLayout()
		}
		this.publishDefinitions()
		this.connecting = this.connect({ login: !keep, sync: true })
	}

	async destroy() {
		this.destroyed = true
		this.poll?.stop()
		this.blink?.stop()
		this.meter?.stop()
		// Companion gives a module 5 s to stop; an encoder that hangs would take longer.
		let timer
		if (this.lph) await Promise.race([this.lph.logout().catch(() => {}), new Promise((r) => (timer = setTimeout(r, 3000)))])
		clearTimeout(timer)
	}

	getConfigFields() {
		return getConfigFields(this.state?.channels, this.config)
	}

	publishDefinitions() {
		this.setActionDefinitions(getActions(this))
		const feedbacks = getFeedbacks(this)
		this.setFeedbackDefinitions(feedbacks)
		this.feedbackIds = Object.keys(feedbacks)
		this.setVariableDefinitions(defineVariables(this.state, this.enableMix))
		// With values from the start: a variable without one reads as missing.
		updateVariables(this, this.state, this.enableMix)
		this.setPresetDefinitions(...getPresets(this))
		this.lastCounts = this.state.countsSignature()
	}

	/** Called after each poll: re-publish if counts changed, then refresh the UI. */
	afterPoll() {
		// Track the push first, so a failure further down never leaves the blinking
		// state behind the data.
		this.blink?.track(this.state)
		if (this.state.countsSignature() !== this.lastCounts) this.publishDefinitions()
		if (this.enableMix) this.prepared.observe()
		updateVariables(this, this.state, this.enableMix)
		this.refreshStatus()
		if (this.feedbackIds && this.feedbackIds.length) this.checkFeedbacks(...this.feedbackIds)
		this.audio?.reconcile()
	}

	renderClock() {
		// A clock that keeps running would look live while the LinkPi is not answering.
		if (this.state?.pushing && this.state.reachable) this.setVariableValues({ elapsed: hhmmss(this.state.elapsedMs()) })
	}

	pokePoll() {
		this.poll?.poke()
	}

	/**
	 * Run a write to the encoder after any write already under way. Writes read a whole
	 * settings file, change a part and write it back; two at once would each put
	 * back the other's old values. Buttons, the audio modes and SYNC all go through here.
	 */
	serial(fn, { maxWaitMs, queue = 'mix' } = {}) {
		// Two queues, as the Push list and the mix are saved apart: a STOP must not wait for a
		// Cut that hangs. A mix write still waits for the push writes before it (STOP ALL and
		// a Cut on one button: the Cut must not be seen on air); a start waits for the mix
		// writes before it, see starting(). A Settings sync ('all') runs alone.
		const chains = (this.chains = this.chains || {})
		// Recording has a queue of its own: it touches neither.
		const before = queue === 'push' || queue === 'rec' ? [chains[queue]] : [chains.push, chains.mix]
		const isPush = queue === 'push' || queue === 'all'
		if (isPush) this.pendingPush = (this.pendingPush || 0) + 1
		const queued = Date.now()
		this.pendingWrites = (this.pendingWrites || 0) + 1
		const run = Promise.all(before).then(async () => {
			if (this.destroyed) throw new Error('module stopped')
			// A button press that waited this long (the encoder was not answering) is
			// dropped: run late, a row of toggles would flip things long after the fact.
			if (maxWaitMs && Date.now() - queued > maxWaitMs) throw new Error(`dropped: waited over ${Math.round(maxWaitMs / 1000)} s for the LinkPi`)
			try {
				return await fn()
			} finally {
				// Counted as it ends, before the read that follows it is asked for, so a
				// read that started before it is not applied but that read is.
				this.writes = (this.writes || 0) + 1
			}
		})
		const end = run.catch(() => {}).then(() => {
			this.pendingWrites -= 1
			if (isPush) this.pendingPush -= 1
		})
		for (const q of queue === 'all' ? ['push', 'mix'] : [queue]) chains[q] = end
		return run
	}

	setOk() {
		this.statusKey = null
		this.refreshStatus()
	}

	/**
	 * Connected: OK, or a warning in Companion's own connection status (the
	 * yellow mark) when the encoder is short of memory. An encoder that ran out of memory
	 * once took logins but dropped every session until it was rebooted.
	 */
	refreshStatus() {
		if (!this.state.reachable) return
		const mem = this.state.mem
		const memWarn = mem >= REBOOT_MEM ? `LinkPi memory ${mem}% — reboot the LinkPi soon` : null
		const other = this.unsynced()
		const warn = memWarn || (other.length ? `${other.join(', ')}: address or key not on the LinkPi yet. Use SYNC TO LINKPI, or it keeps the old one` : null)
		const key = warn || 'ok'
		if (key === this.statusKey) return
		this.statusKey = key
		// Logged once per climb, not at every percent.
		if (memWarn && !this.memWarned) this.log('warn', memWarn)
		// Not again for every step between 74 and 75 %.
		this.memWarned = !!memWarn || (this.memWarned && mem >= REBOOT_MEM - 5)
		this.updateStatus(warn ? InstanceStatus.UnknownWarning : InstanceStatus.Ok, warn)
	}

	/** Targets in use whose address in the form is not what the LinkPi would send to. */
	unsynced() {
		return this.state.platforms.slice(0, TARGET_SLOTS).flatMap((t, i) => {
			const c = (k) => String(this.config[`target_${i + 1}_${k}`] || '').trim()
			if (!t || !this.targetInUse(i) || !c('url')) return []
			const there = splitAddress(t.path)
			const server = (u) => u.replace(/\/+$/, '')
			const theirs = joinAddress(there.url, there.key, there.login)
			// Without a key here (a form restored from an export) only the server can differ.
			const same = joinAddress(c('url'), c('key'), c('login') || there.login) === theirs || (!c('key') && server(c('url')) === server(there.url))
			return same ? [] : [this.targetLabel(i)]
		})
	}

	/** The push buttons, drawn from the state as it is now rather than at the next read. */
	showPush() {
		this.blink?.track(this.state)
		if (this.feedbackIds && this.feedbackIds.length) this.checkFeedbacks(...this.feedbackIds)
	}

	setFailure(message) {
		// Once per message, not at every failed read.
		const key = 'failed: ' + message
		if (key === this.statusKey) return
		this.statusKey = key
		this.updateStatus(InstanceStatus.ConnectionFailure, message)
	}
}

LinkpiConnectInstance.UpgradeScripts = UpgradeScripts
module.exports = LinkpiConnectInstance
