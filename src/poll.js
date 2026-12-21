// The polling loops. Fast tier: the live push state, input signal and what the
// mix is showing (so audio-follow-video tracks a cut made on the encoder within a
// second). Slow tier: the config-shaped calls. The elapsed clock ticks on its own.
const crypto = require('node:crypto')
const { P } = require('./api.js')

// How often the network inputs' preview snapshots are compared.
const SNAP_MS = 2000
const { linkVariables } = require('./variables.js')

class Poll {
	constructor(self) {
		this.self = self
		this.fast = null
		this.slow = null
		this.clock = null
		this.failures = 0
	}

	start() {
		this.stop()
		const c = this.self.config
		this.fastTick()
		this.slowTick()
		this.fast = setInterval(() => this.fastTick(), Math.max(250, Number(c.fastPoll) || 1000))
		this.slow = setInterval(() => this.slowTick(), Math.max(1000, Number(c.slowPoll) || 5000))
		this.clock = setInterval(() => this.self.renderClock(), 1000)
		this.snap = setInterval(() => this.snapTick(), SNAP_MS)
	}

	stop() {
		for (const t of ['fast', 'slow', 'clock', 'snap']) {
			if (this[t]) clearInterval(this[t])
			this[t] = null
		}
	}

	poke() {
		this.fastTick()
		this.slowTick()
	}

	async fastTick() {
		const { self } = this
		try {
			const [pstate, vi, layout, inputs, volume] = await Promise.all([
				self.lph.get(P.pushState),
				self.lph.get(P.vi),
				self.enableMix ? self.lph.get(P.layout).catch(() => null) : null,
				// From the web page's RPC: signal for HDMI/SDI and USB, and the audio
				// levels a network input's signal is judged by. Optional extras.
				self.lph.rpc('enc.getInputState').catch(() => null),
				self.lph.rpc('enc.getVolume').catch(() => null),
			])
			self.state.applyPushState(pstate)
			self.state.applyVi(vi)
			if (layout) self.state.applyLayout(layout)
			if (inputs) self.state.applyInputState(inputs)
			if (volume) self.state.applyVolume(volume)
			self.state.lastOkAt = Date.now()
			this.ok()
			self.afterPoll(false)
		} catch (e) {
			this.fail(e)
		}
	}

	async slowTick() {
		const { self } = this
		try {
			const [push, sys, enc, out] = await Promise.all([
				self.lph.get(P.pushConf),
				self.lph.get(P.sys).catch(() => null),
				self.lph.get(P.enc).catch(() => null),
				self.lph.get(P.output).catch(() => null),
			])
			self.state.applyPushConf(push)
			self.state.applySys(sys)
			if (enc) self.state.applyChannels(enc)
			if (out) self.state.applyOutputs(out)
			if (self.enableMix) {
				const deflay = await self.lph.get(P.deflay).catch(() => null)
				if (deflay) self.state.applyLayouts(deflay)
			}
			this.ok()
			self.afterPoll(true)
		} catch (e) {
			this.fail(e)
		}
	}

	/**
	 * Network inputs report no signal of their own, so look at their pictures:
	 * ask the encoder for fresh preview snapshots (the web page's enc.snap) and hash
	 * each network input's. A changing snapshot means pictures are arriving.
	 */
	async snapTick() {
		const { self } = this
		if (this.snapBusy || !self.enableMix) return
		const nets = new Set(self.state.channels.filter((c) => c.type === 'net' && c.enable).map((c) => Number(c.id)))
		if (!nets.size) return
		this.snapBusy = true
		try {
			const list = await self.lph.rpc('enc.snap')
			for (const s of Array.isArray(list) ? list : []) {
				if (!nets.has(Number(s.id)) || !s.path) continue
				const buf = await self.lph.bytes(`${s.path}?rnd=${Date.now()}`).catch(() => null)
				if (buf) self.state.applySnap(Number(s.id), crypto.createHash('md5').update(buf).digest('hex'))
			}
		} catch (e) {
			// Optional: without snapshots a network input is judged by its sound alone.
		} finally {
			this.snapBusy = false
		}
	}

	ok() {
		if (!this.self.state.reachable || this.failures) {
			if (this.failures) this.self.log('info', `LinkPi answering again after ${this.failures} failed poll(s)`)
			this.self.state.reachable = true
			this.self.state.sessionRefused = false
			this.failures = 0
			this.self.setOk()
		}
	}

	fail(e) {
		const { self } = this
		// Log the first failure of a run (not every second of an outage).
		if (!this.failures) self.log('warn', 'Poll failed: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e))
		this.failures += 1
		self.state.reachable = false
		self.state.sessionRefused = !!e?.sessionRefused
		// The variables are otherwise only refreshed after a good poll.
		self.setVariableValues(linkVariables(self.state))
		if (!self.state.sessionRefused) return self.setFailure(e.message)
		// The encoder takes the login but drops the session. Read its memory
		// use, so the red status can say how full it is.
		self.setFailure(e.message)
		self.lph
			.rpc('enc.getSysState')
			.then((r) => {
				const mem = Number(r?.mem)
				if (!Number.isFinite(mem) || !self.state.sessionRefused) return
				self.state.mem = mem
				self.setFailure(`LinkPi drops the login session (memory ${mem}%) — reboot the LinkPi`)
				self.checkFeedbacks('reboot_needed', 'mem_high')
			})
			.catch(() => {})
	}
}

module.exports = { Poll }
