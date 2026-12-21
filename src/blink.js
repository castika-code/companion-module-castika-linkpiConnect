// The animated push states. A 100 ms tick works out which phase each blinking
// button is in, and re-checks the two styling feedbacks only when a phase flips,
// so an idle encoder costs nothing.
//
//   live     slow blink: long red, short black
//   stalled  a problem: fast orange <-> black for a few seconds, then solid orange
//   conn     just started and not flowing yet: solid orange, no alarm
const { BLACK, RED, ORANGE } = require('./colors.js')

const T = {
	tickMs: 100,
	liveRedMs: 1500,
	liveBlackMs: 300,
	alertFlashMs: 200,
	alertBurstMs: 3000,
	// A target still at 0 kb/s this soon after it started is connecting, not
	// stalled. One that was flowing and dropped to 0 is stalled at once.
	stallGraceMs: 5000,
}

const PHASE_COLOR = {
	'live-on': RED,
	'live-off': BLACK,
	conn: ORANGE,
	'alert-on': ORANGE,
	'alert-off': BLACK,
	'alert-solid': ORANGE,
}

class Blink {
	constructor(self) {
		this.self = self
		this.timer = null
		this.targets = {} // platform index -> tracker, while that target is pushing
		this.all = null // tracker for the push as a whole
		this.sig = ''
	}

	start() {
		this.stop()
		this.timer = setInterval(() => this.tick(), T.tickMs)
	}

	stop() {
		if (this.timer) clearInterval(this.timer)
		this.timer = null
	}

	/** Called after every poll with the fresh state. */
	track(state) {
		const now = Date.now()
		for (let i = 0; i < state.platforms.length; i++) {
			const p = state.platforms[i] || {}
			if (state.pushing && p.enable) this.targets[i] = this.step(this.targets[i], state.speed[i] || 0, now)
			else delete this.targets[i]
		}
		for (const k of Object.keys(this.targets)) if (Number(k) >= state.platforms.length) delete this.targets[k]
		const total = state.speed.reduce((a, b) => a + b, 0)
		this.all = state.pushing ? this.step(this.all, total, now) : null
	}

	step(t, kbps, now) {
		const tr = t || { flowed: false, zeroSince: null }
		if (kbps > 0) {
			tr.flowed = true
			tr.zeroSince = null
		} else if (tr.zeroSince === null) {
			tr.zeroSince = now
		}
		return tr
	}

	livePhase(now) {
		return now % (T.liveRedMs + T.liveBlackMs) < T.liveRedMs ? 'live-on' : 'live-off'
	}

	phase(t, now) {
		if (!t) return null
		if (t.zeroSince === null) return this.livePhase(now)
		const stalledAt = t.flowed ? t.zeroSince : t.zeroSince + T.stallGraceMs
		if (now < stalledAt) return 'conn'
		const age = now - stalledAt
		// How long the fast flash lasts is a connection setting; 0 keeps it flashing
		// for as long as the target stays stalled.
		const s = Number(this.self.config?.alarmSeconds)
		const burstMs = Number.isFinite(s) ? s * 1000 : T.alertBurstMs
		if (burstMs <= 0 || age < burstMs) return Math.floor(age / T.alertFlashMs) % 2 === 0 ? 'alert-on' : 'alert-off'
		return 'alert-solid'
	}

	/**
	 * Colour of a pushing target, or of the push as a whole (index undefined), given
	 * the rate the button is showing. Data flowing is live, whatever the tracker
	 * last saw, so the colour can never disagree with the kb/s on the button; the
	 * tracker only decides, at 0 kb/s, between still connecting and stalled.
	 */
	color(index, kbps) {
		const now = Date.now()
		if (kbps > 0) return PHASE_COLOR[this.livePhase(now)]
		const ph = this.phase(index === undefined ? this.all : this.targets[index], now)
		return PHASE_COLOR[ph] ?? ORANGE
	}

	tick() {
		const now = Date.now()
		const parts = [String(this.phase(this.all, now))]
		for (const k of Object.keys(this.targets)) parts.push(`${k}:${this.phase(this.targets[k], now)}`)
		const sig = parts.join('|')
		if (sig !== this.sig) {
			this.sig = sig
			this.self.checkFeedbacks('push_state_style', 'push_all_tile', 'target_tile')
		}
	}
}

module.exports = { Blink }
