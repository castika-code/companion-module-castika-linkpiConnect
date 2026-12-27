// Audio levels for the meter buttons, read from the encoder's own web-page RPC
// (enc.getVolume: {L, R} per channel id, 0-96 — the LPH API has no levels). It
// polls only while some meter button is on a page, and repaints only on change.
const POLL_MS = 250
// On the encoder's 0-96 scale. Alive: anything above the noise floor. Clip: the top
// of the scale. The clip lamp holds a while so a short peak is not missed.
const { State } = require('./state.js')
const ALIVE_FROM = State.ALIVE_FROM
const CLIP_FROM = 95
const CLIP_HOLD_MS = 2000
const HOLD_MS = 1500 // how long the peak-hold line stands before it falls

class Meter {
	constructor(self) {
		this.self = self
		this.users = new Set() // feedback ids of the meter buttons in use
		this.timer = null
		this.busy = false
		this.failed = false
		this.clipUntil = {} // `${chId}:L|R` -> time the clip lamp goes out
		this.holds = {} // `${chId}:L|R` -> { v, until }, the peak-hold line
	}

	/** [{level, hold, alive, clip}] for L then R of one channel id. */
	sides(chId) {
		const state = this.self.state
		// A frozen reading (a dead stream's last level) shows as silence.
		const v = (chId != null && !state.isFrozen(chId) && state.volume[chId]) || { L: 0, R: 0 }
		const now = Date.now()
		return ['L', 'R'].map((k) => ({
			level: v[k],
			hold: (this.holds[`${chId}:${k}`] || {}).v || 0,
			alive: v[k] >= ALIVE_FROM,
			clip: (this.clipUntil[`${chId}:${k}`] || 0) > now,
		}))
	}

	/** The highest level lately, left standing a moment as on the OBS meter. */
	updateHolds() {
		const now = Date.now()
		this.self.state.volume.forEach((raw, ch) => {
			const v = this.self.state.isFrozen(ch) ? { L: 0, R: 0 } : raw
			for (const k of ['L', 'R']) {
				const key = `${ch}:${k}`
				const h = this.holds[key]
				if (!h || v[k] >= h.v || h.until <= now) this.holds[key] = { v: v[k], until: now + HOLD_MS }
			}
		})
	}

	/** Start or extend clip holds; true when a lamp turned on or went out. */
	updateClips() {
		const now = Date.now()
		this.self.state.volume.forEach((v, ch) => {
			if (this.self.state.isFrozen(ch)) return
			for (const k of ['L', 'R']) if (v[k] >= CLIP_FROM) this.clipUntil[`${ch}:${k}`] = now + CLIP_HOLD_MS
		})
		const lit = Object.keys(this.clipUntil)
			.filter((key) => this.clipUntil[key] > now)
			.sort()
			.join(',')
		const changed = lit !== this.lastLit
		this.lastLit = lit
		return changed
	}

	subscribe(id) {
		this.users.add(id)
		if (!this.timer) this.timer = setInterval(() => this.tick(), POLL_MS)
	}

	unsubscribe(id) {
		this.users.delete(id)
		if (!this.users.size) this.stop()
	}

	stop() {
		if (this.timer) clearInterval(this.timer)
		this.timer = null
	}

	/** The meter feedback is gone (Mix controls off): no unsubscribe will come. */
	stopAll() {
		this.users.clear()
		this.stop()
	}

	/** No levels can be read: bars, peak lines and clip lamps go out, drawn once. */
	silence() {
		const lit = Object.keys(this.holds).length || Object.keys(this.clipUntil).length
		this.holds = {}
		this.clipUntil = {}
		this.lastLit = ''
		if (this.self.state.applyVolume([]) || lit) this.self.checkFeedbacks('audio_meter')
	}

	async tick() {
		if (this.busy) return // a slow answer is never stacked
		if (this.self.lph.held?.()) {
			// Nothing is asked during a login hold, and the last level is not shown as if live.
			this.silence()
			return
		}
		this.busy = true
		try {
			const list = await this.self.lph.rpc('enc.getVolume')
			if (this.failed) this.self.log('info', 'Audio levels answering again')
			this.failed = false
			const moved = this.self.state.applyVolume(list)
			this.updateHolds()
			const clips = this.updateClips()
			// A stream that froze changes nothing in the numbers, so watch for it.
			const frozen = this.self.state.volume.map((_, ch) => (this.self.state.isFrozen(ch) ? ch : '')).join(',')
			const froze = frozen !== this.lastFrozen
			this.lastFrozen = frozen
			if (moved || clips || froze) this.self.checkFeedbacks('audio_meter')
		} catch (e) {
			if (!this.failed) this.self.log('warn', 'Reading audio levels failed: ' + e.message)
			this.failed = true
			this.silence()
		} finally {
			this.busy = false
		}
	}
}

module.exports = { Meter }
