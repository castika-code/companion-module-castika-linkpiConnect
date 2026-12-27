// The polling loops. Fast tier: the live push state, input signal and what the
// mix is showing (so audio-follow-video tracks a cut made on the encoder within a
// second). Slow tier: the config-shaped calls. The elapsed clock ticks on its own.
const crypto = require('node:crypto')
const { P } = require('./api.js')

// How often the network inputs' preview snapshots are compared.
const SNAP_MS = 2000
const { linkVariables } = require('./variables.js')
const { redact } = require('./util.js')

class Poll {
	constructor(self) {
		this.self = self
		this.fast = null
		this.slow = null
		this.clock = null
		this.failures = 0
		this.inputFails = 0
		this.pushConfFails = 0
		this.runId = 0
	}

	start() {
		this.stop()
		if (!this.self.lph.host) return // nothing to read until an address is set
		const c = this.self.config
		this.tick('fast')
		this.tick('slow')
		this.fast = setInterval(() => this.tick('fast'), Math.max(250, Number(c.fastPoll) || 1000))
		this.slow = setInterval(() => this.tick('slow'), Math.max(1000, Number(c.slowPoll) || 5000))
		this.clock = setInterval(() => this.self.renderClock(), 1000)
		this.snap = setInterval(() => this.snapTick(), SNAP_MS)
	}

	stop() {
		for (const t of ['fast', 'slow', 'clock', 'snap']) {
			if (this[t]) clearInterval(this[t])
			this[t] = null
		}
		// Reads still out belong to the run that ended: their answers and failures are
		// dropped, and they do not hold up the next run.
		this.runId += 1
		this.busy = {}
		this.rerun = {}
		this.layoutFails = 0
		this.inputFails = 0
		this.pushConfFails = 0
		this.extrasBusy = false
	}

	/** Read again now (after a write); a read already under way is followed by one more. */
	poke() {
		if (!this.fast) return // stopped: a new address is being taken, or the module ends
		this.tick('fast', true)
		this.tick('slow', true)
	}

	/**
	 * One read of a kind at a time. On a slow or offline encoder the ticks would
	 * otherwise pile up, and an old answer landing late would overwrite a newer one.
	 */
	async tick(kind, again = false) {
		const busy = (this.busy = this.busy || {})
		const rerun = (this.rerun = this.rerun || {})
		if (busy[kind]) {
			if (again) rerun[kind] = true
			return
		}
		busy[kind] = true
		try {
			await (kind === 'fast' ? this.fastTick() : this.slowTick())
		} finally {
			busy[kind] = false
		}
		if (rerun[kind] && this.fast) {
			rerun[kind] = false
			this.tick(kind)
		}
	}

	/** A write finished while this read was out: its answer may predate it, so read again. */
	stale(kind, writes, run) {
		if (run !== undefined && run !== this.runId) return true // from before a restart: dropped
		if (this.self.writes === writes) return false
		this.rerun = this.rerun || {}
		this.rerun[kind] = true
		return true
	}

	/**
	 * A read that goes along with a main one. One of a kind at a time, unless a write made
	 * the one under way out of date. Its answer is applied by applyBeside(), or by itself
	 * when it comes later than that.
	 */
	beside(kind, get, apply, miss) {
		const { self, runId: run } = this
		const { writes } = self
		const sides = (this.sides = this.sides || {})
		const busy = sides[kind]
		if (busy && busy.writes === writes && busy.run === run) return busy
		const s = (sides[kind] = { writes, run, apply, miss })
		s.done = get()
			.catch(() => null)
			.then((v) => {
				if (sides[kind] === s) delete sides[kind]
				s.here = true
				s.value = v
				if (!s.late || run !== this.runId || writes !== self.writes) return
				s.settled = true // here, so not again by a tick that is waiting for it too
				if (v) apply(v)
				else miss?.()
				this.after(false)
			})
			.catch(() => {}) // an answer of the wrong shape, after its turn
		return s
	}

	applyBeside(sides) {
		for (const s of sides) {
			if (s.settled) continue
			if (!s.here) s.late = true
			else if (s.value) s.apply(s.value)
			else s.miss?.()
		}
	}

	/** Wait for all of these, but no longer than `ms`. */
	async within(ms, promises) {
		let timer
		await Promise.race([Promise.all(promises), new Promise((r) => (timer = setTimeout(r, ms)))])
		clearTimeout(timer)
	}

	async fastTick() {
		const { self } = this
		const held = self.lph.held?.()
		const run = this.runId
		if (held) return this.fail(held, run)
		const writes = self.writes
		try {
			const extras = this.readExtras(run)
			const vi = this.beside('vi', () => self.lph.get(P.vi), (v) => self.state.applyVi(v))
			const layout = self.enableMix
				? this.beside(
						'layout',
						() => self.lph.get(P.layout),
						(d) => {
							this.layoutFails = 0
							self.state.applyLayout(d)
						},
						() => {
							if ((++this.layoutFails !== 2 && self.state.reachable) || !(self.state.curLayId >= 0)) return
							// The rest answers but the layout does not: better "not known" than an old
							// picture shown as on air, here or on a tally reading the variables.
							self.log('warn', 'The LinkPi does not answer what the mix shows: layout and slots are shown as unknown until it does')
							self.state.forgetLayout()
						},
					)
				: null
			const pstate = await self.lph.get(P.pushState)
			const pushAt = Date.now()
			// On the buttons at once: another read that hangs must not hold it up.
			if (self.state.reachable && !this.failures && run === this.runId && self.writes === writes) {
				self.state.applyPushState(pstate, pushAt)
				self.showPush?.()
			}
			// Back after an outage the layout is waited for: never Ok over an old one.
			if (layout && !self.state.reachable) await layout.done
			// The others are normally there by now, and never waited for long, so they
			// cannot hold up the push state.
			await this.within(300, [extras, vi.done, layout?.done])
			if (this.stale('fast', writes, run)) return
			self.state.applyPushState(pstate, pushAt)
			this.applyBeside(layout ? [vi, layout] : [vi])
			self.state.lastOkAt = Date.now()
		} catch (e) {
			return this.fail(e, run)
		}
		// Only this read, which carries the layout, says the LinkPi is there; and the
		// status turns Ok after the fresh values are out, never over old ones.
		const back = this.ok()
		this.after(false)
		if (back) {
			self.setOk()
			// The Push list too, now: the target buttons wait for it.
			this.tick('slow', true)
		}
	}

	/**
	 * From the web page's RPC: signal for HDMI/SDI and USB, and the audio levels a
	 * network input's signal is judged by. Optional, and one read at a time.
	 */
	async readExtras(run) {
		if (this.extrasBusy) return
		this.extrasBusy = true
		const { self } = this
		const [inputs, volume] = await Promise.all([self.lph.rpc('enc.getInputState').catch(() => null), self.lph.rpc('enc.getVolume').catch(() => null)])
		if (run !== this.runId) return
		this.extrasBusy = false
		// Missing twice while the rest answers: old flags must not pass for what is there now.
		if (inputs) {
			this.inputFails = 0
			self.state.applyInputState(inputs)
		} else if (self.state.reachable && ++this.inputFails >= 2) self.state.forgetInputState()
		if (volume) self.state.applyVolume(volume)
	}

	async slowTick() {
		const { self } = this
		if (self.lph.held?.()) return
		const writes = self.writes
		const run = this.runId
		try {
			// The rest is read beside the Push list: none of it holds the target buttons up.
			const { state } = self
			const sides = [
				this.beside('sys', () => self.lph.get(P.sys), (d) => state.applySys(d)),
				this.beside('enc', () => self.lph.get(P.enc), (d) => state.applyChannels(d)),
				this.beside('out', () => self.lph.get(P.output), (d) => state.applyOutputs(d)),
			]
			if (self.enableMix) {
				sides.push(this.beside('deflay', () => self.lph.get(P.deflay), (d) => state.applyLayouts(d)))
				// The slot geometry is read at connect; if that failed (the encoder was
				// down), keep asking until it comes.
				if (!Object.keys(state.layoutShapes).length) sides.push(this.beside('shapes', () => self.lph.shapes(), (d) => state.applyLayoutShapes(d)))
			}
			const push = await self.lph.get(P.pushConf)
			this.pushConfFails = 0
			// Drawn at once, before the rest: a press goes by what is known here, so the button
			// must show the same.
			const show = () => {
				state.applyPushConf(push)
				self.showPush?.()
			}
			if (state.reachable && run === this.runId && self.writes === writes) show()
			await this.within(1500, sides.map((s) => s.done))
			if (this.stale('slow', writes, run)) return
			show()
			this.applyBeside(sides)
			this.slowFailed = false
		} catch (e) {
			// Twice without the Push list: which targets are on is no longer known.
			if (run === this.runId && self.state.reachable && ++this.pushConfFails >= 2 && !self.state.confLost) {
				self.state.confLost = true
				self.showPush?.()
			}
			// Whether the LinkPi is there is the fast read's to say.
			if (run === this.runId && self.state.reachable && !this.slowFailed) {
				this.slowFailed = true
				self.log('warn', redact(`Reading the LinkPi's settings failed: ${e.message}`))
			}
			return
		}
		this.after(true)
		if (self.encoderKnown === false) self.checkEncoder?.()
	}

	/**
	 * Network inputs report no signal of their own, so look at their pictures:
	 * ask the encoder for fresh preview snapshots (the web page's enc.snap) and hash
	 * each network input's. A changing snapshot means pictures are arriving.
	 */
	async snapTick() {
		const { self } = this
		if (this.snapBusy || !self.enableMix || self.lph.held?.()) return
		const nets = new Set(self.state.channels.filter((c) => c.type === 'net' && c.enable).map((c) => Number(c.id)))
		if (!nets.size) return
		this.snapBusy = true
		const run = this.runId
		try {
			const list = await self.lph.rpc('enc.snap')
			for (const s of Array.isArray(list) ? list : []) {
				if (!nets.has(Number(s.id)) || !s.path) continue
				const buf = await self.lph.bytes(`${s.path}?rnd=${Date.now()}`).catch(() => null)
				if (run !== this.runId) return
				if (buf) self.state.applySnap(Number(s.id), crypto.createHash('md5').update(buf).digest('hex'))
			}
		} catch (e) {
			// Optional: without snapshots a network input is judged by its sound alone.
		} finally {
			this.snapBusy = false
		}
	}

	/** A good fast read. True when the LinkPi was not there before it. */
	ok() {
		if (!this.self.state.reachable || this.failures) {
			if (this.failures) this.self.log('info', `LinkPi answering again after ${this.failures} failed poll(s)`)
			this.self.state.reachable = true
			this.self.state.sessionRefused = false
			this.failures = 0
			// Away long enough to have been replaced by another LinkPi at the same address:
			// its audio modes and prepared layout wait until it is recognised again.
			if (this.downSince && Date.now() - this.downSince > 10000) this.self.encoderKnown = false
			this.downSince = 0
			return true
		}
		return false
	}

	/** Update the buttons after a good read; an error here is the module's, logged once. */
	after(full) {
		try {
			this.self.afterPoll(full)
		} catch (e) {
			if (!this.afterFailed) this.self.log('error', 'Updating the buttons failed: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e))
			this.afterFailed = true
		}
	}

	fail(e, run = this.runId) {
		if (run !== this.runId) return // from before a restart: says nothing about now
		const { self } = this
		// Log the first failure of a run (not every second of an outage).
		if (!this.failures) self.log('warn', redact('Poll failed: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)))
		this.failures += 1
		this.downSince ||= Date.now()
		const was = `${self.state.reachable}|${self.state.sessionRefused}`
		self.state.reachable = false
		self.state.forgetPush()
		self.state.sessionRefused = !!e?.sessionRefused
		// The variables are otherwise only refreshed after a good poll.
		self.setVariableValues({ ...linkVariables(self.state), reachable: 'no' })
		// The buttons that show the link, once per change rather than every tick.
		if (was !== `${self.state.reachable}|${self.state.sessionRefused}`) self.checkFeedbacks('device_reachable', 'linkpi_health', 'reboot_needed', 'push_all_tile', 'target_tile', 'push_state_style')
		if (!self.state.sessionRefused) return self.setFailure(redact(e.message))
		// The encoder takes the login but drops the session. Read its memory
		// use, so the red status can say how full it is: one read at a time, at most
		// every 10 s, on an encoder already short of memory.
		const memMsg = (m) => `LinkPi drops the login session (memory ${m}%) — reboot the LinkPi`
		self.setFailure(self.state.mem > 0 ? memMsg(self.state.mem) : e.message)
		if (this.memBusy || Date.now() - (this.memAt || 0) < 10000) return
		this.memBusy = true
		this.memAt = Date.now()
		self.lph
			.rpc('enc.getSysState')
			.then((r) => {
				const mem = Number(r?.mem)
				if (run !== this.runId || !Number.isFinite(mem) || !self.state.sessionRefused) return
				self.state.mem = mem
				self.setFailure(memMsg(mem))
				self.checkFeedbacks('reboot_needed', 'mem_high')
			})
			.catch(() => {
				if (run !== this.runId) return
				// No answer at all: the encoder is off or rebooting, not hung. Try to log
				// in again in a few seconds instead of waiting out the back-off.
				self.state.sessionRefused = false
				self.lph.retrySoon?.()
				self.setFailure('LinkPi not answering')
				self.setVariableValues(linkVariables(self.state))
				self.checkFeedbacks('linkpi_health', 'reboot_needed')
			})
			.finally(() => (this.memBusy = false))
	}
}

module.exports = { Poll }
