// The instance class. It builds the transport, the state cache and the poll loops,
// then wires the dynamic actions, feedbacks, variables and presets.
// The single state object is the hub: the poll writes it, the variables and
// feedbacks read it, the actions read it for their choices and write to the encoder
// through the transport.
const { InstanceBase, InstanceStatus } = require('@companion-module/base')
const { Lph } = require('./lph.js')
const { State } = require('./state.js')
const { Poll } = require('./poll.js')
const { Blink } = require('./blink.js')
const { AudioFollow } = require('./audio.js')
const { Meter } = require('./meter.js')
const { P } = require('./api.js')
const { hhmmss } = require('./util.js')
const { getConfigFields, missingDefaults, TARGET_SLOTS, protocolToBox } = require('./config.js')
const { defineVariables, updateVariables } = require('./variables.js')
const { getActions } = require('./actions.js')
const { getFeedbacks } = require('./feedbacks.js')
const { getPresets } = require('./presets.js')
const { Prepared } = require('./prepared.js')
const UpgradeScripts = require('./upgrades.js')

// LinkPi memory at which a reboot is called for (it once filled up and then
// dropped every login session until rebooted).
const REBOOT_MEM = 90

class LinkpiConnectInstance extends InstanceBase {
	async init(config, isFirstInit, secrets) {
		this.applyConfig(config, secrets)

		const fill = missingDefaults(config)
		if (Object.keys(fill).length) {
			Object.assign(this.config, fill)
			this.persistConfig()
		}

		this.state = new State()
		this.lph = new Lph(this.config)
		this.poll = new Poll(this)
		this.blink = new Blink(this)
		this.audio = new AudioFollow(this)
		this.meter = new Meter(this)
		this.prepared = new Prepared(this)
		this.lastCounts = ''

		this.updateStatus(InstanceStatus.Connecting)
		this.publishDefinitions()
		await this.firstConnect()
		this.poll.start()
		this.blink.start()
	}

	applyConfig(config, secrets) {
		// Secret-text fields (password and the per-target stream keys) arrive in
		// `secrets`, not `config`, and are absent when the form was saved without
		// retyping them, so fall back to the value already held.
		const prev = this.config || {}
		this.config = { ...config }
		this.config.password = secrets?.password ?? prev.password ?? ''
		for (let i = 1; i <= TARGET_SLOTS; i++) {
			const k = `target_${i}_key`
			this.config[k] = secrets?.[k] ?? prev[k] ?? ''
		}
		this.enableMix = this.config.enableMix !== false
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
		let withSecrets = false
		try {
			if (!this.state.reachable) throw new Error('the LinkPi is not connected')
			if (dir === 'to_linkpi') await this.serial(() => this.exportToBox())
			else {
				await this.serial(() => this.importFromBox())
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
		if (live) throw new Error('the LinkPi is pushing; stop the broadcast first')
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
			set(t, 'path', key ? url.replace(/\/+$/, '') + '/' + key : url)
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
	async importFromBox() {
		const conf = await this.lph.get(P.pushConf)
		if (!conf || !Array.isArray(conf.url)) throw new Error('the LinkPi gave no Push list')
		const enc = await this.lph.get(P.enc).catch(() => null)
		if (enc) this.state.applyChannels(enc)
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
			const split = t.type === 'webrtc' || t.type === 'trtc' ? null : path.match(/^(rtmps?:\/\/[^/]+\/.+)\/([^/]+)$/i)
			this.config[`target_${n}_url`] = split ? split[1] : path
			this.config[`target_${n}_key`] = split ? split[2] : ''
			this.config[`target_${n}_enable`] = !!path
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
		for (let i = 1; i <= TARGET_SLOTS; i++) delete plain[`target_${i}_key`]
		if (!withSecrets) return this.saveConfig(plain)
		// Stream keys read from the LinkPi go to the secret fields, never the config.
		const secrets = { password: this.config.password }
		for (let i = 1; i <= TARGET_SLOTS; i++) secrets[`target_${i}_key`] = this.config[`target_${i}_key`] || ''
		this.saveConfig(plain, secrets)
	}

	async firstConnect({ login = true } = {}) {
		try {
			if (login) await this.lph.login()
			if (this.enableMix) {
				const deflay = await this.lph.get(P.deflay).catch(() => null)
				if (deflay) this.state.applyLayouts(deflay)
				// The slot geometry the encoder's web page draws its layouts from, for the
				// layout buttons' pictures. Without it they are plain text buttons.
				const shapes = await this.lph.file('/config/defLays.json').catch(() => null)
				if (shapes) this.state.applyLayoutShapes(shapes)
			}
			this.state.reachable = true
			this.updateStatus(InstanceStatus.Ok)
			this.publishDefinitions()
		} catch (e) {
			this.state.reachable = false
			this.updateStatus(InstanceStatus.ConnectionFailure, e.message)
		}
	}

	async configUpdated(config, secrets) {
		this.poll.stop()
		const was = `${this.lph.host}|${this.lph.user}|${this.lph.pass}`
		this.applyConfig(config, secrets)
		this.lph.setConfig(this.config)
		// An encoder short of memory refuses new logins while the session it already
		// holds keeps working, so saving the form must not throw that session away.
		// Log in again only when the address or the login itself changed.
		const keep = !!this.lph.hashes && was === `${this.lph.host}|${this.lph.user}|${this.lph.pass}`
		if (!keep) this.lph.reset()
		this.publishDefinitions()
		await this.firstConnect({ login: !keep })
		await this.runSync()
		this.poll.start()
	}

	async destroy() {
		this.poll?.stop()
		this.blink?.stop()
		this.meter?.stop()
		if (this.lph) await this.lph.logout().catch(() => {})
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
		this.refreshStatus()
		updateVariables(this, this.state, this.enableMix)
		if (this.feedbackIds && this.feedbackIds.length) this.checkFeedbacks(...this.feedbackIds)
		this.audio?.reconcile()
	}

	renderClock() {
		if (this.state?.pushing) this.setVariableValues({ elapsed: hhmmss(this.state.elapsedMs()) })
	}

	pokePoll() {
		this.poll?.poke()
	}

	/**
	 * Run a write to the encoder after any write already under way. Writes read a whole
	 * settings file, change a part and write it back; two at once would each put
	 * back the other's old values. Buttons, the audio modes and SYNC all go through here.
	 */
	serial(fn) {
		const run = (this.writeChain || Promise.resolve()).then(fn)
		this.writeChain = run.catch(() => {})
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
		const warn = mem >= REBOOT_MEM ? `LinkPi memory ${mem}% — reboot the LinkPi soon` : null
		const key = warn || 'ok'
		if (key === this.statusKey) return
		this.statusKey = key
		if (warn) this.log('warn', warn)
		this.updateStatus(warn ? InstanceStatus.UnknownWarning : InstanceStatus.Ok, warn)
	}

	setFailure(message) {
		this.statusKey = null
		this.updateStatus(InstanceStatus.ConnectionFailure, message)
	}
}

LinkpiConnectInstance.UpgradeScripts = UpgradeScripts
module.exports = LinkpiConnectInstance
