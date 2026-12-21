// Per-source audio modes, ATEM-style:
//   on   always in the mix
//   off  never in the mix
//   afv  audio follows video: in the mix only while its video is on program,
//        which is the mix's first slot
//   (unset) left as the encoder has it, so the encoder's own audio settings stay usable
// The encoder keeps only a list of sources in the mix and knows nothing of AFV, so
// the module applies the modes: right away when it cuts, and after every poll
// for a cut made anywhere else.
const { P } = require('./api.js')

const MODES = ['on', 'off', 'afv']

class AudioFollow {
	constructor(self) {
		this.self = self
		this.busy = false
		this.lastWant = ''
		this.lastWriteAt = 0
	}

	modes() {
		try {
			const m = JSON.parse(this.self.config?.audio_modes || '{}')
			return m && typeof m === 'object' ? m : {}
		} catch {
			return {}
		}
	}

	mode(id) {
		const m = this.modes()[String(id)]
		return MODES.includes(m) ? m : null
	}

	/** Whether a source has a picture to follow (the line and USB-mic inputs do not). */
	canFollow(id) {
		return /^\d+$/.test(String(id))
	}

	setMode(id, mode) {
		const m = this.modes()
		if (MODES.includes(mode)) m[String(id)] = mode
		else delete m[String(id)]
		this.self.config.audio_modes = JSON.stringify(m)
		this.self.persistConfig()
	}

	/** The next mode for a cycling button: OFF -> ON -> AFV -> OFF (no AFV for line / USB mic). */
	nextMode(id) {
		const cur = this.mode(id) || (this.self.state.srcA.includes(String(id)) ? 'on' : 'off')
		if (cur === 'off') return 'on'
		if (cur === 'on') return this.canFollow(id) ? 'afv' : 'off'
		return 'off'
	}

	anyManaged() {
		return Object.values(this.modes()).some((m) => MODES.includes(m))
	}

	/** The mix audio list the modes call for, with `program` the source on program. */
	desired(srcA, program) {
		const known = this.self.state.audioSources().map((s) => s.id)
		const cur = srcA.map(String)
		const out = []
		for (const id of known) {
			const m = this.mode(id)
			let want
			if (m === 'on') want = true
			else if (m === 'off') want = false
			else if (m === 'afv') want = this.canFollow(id) && id === program
			else want = cur.includes(id)
			if (want) out.push(id)
		}
		// Anything in the encoder's list the module does not know about is left alone.
		for (const id of cur) if (!known.includes(id) && !out.includes(id)) out.push(id)
		return out
	}

	programOf(srcV) {
		return Array.isArray(srcV) && srcV.length ? String(srcV[0]) : null
	}

	/** After a poll: bring the encoder's mix audio in line with the modes. */
	async reconcile() {
		const { self } = this
		const st = self.state
		// Wait for the encoder's channel list too, so "known sources" is the real list.
		if (!self.enableMix || this.busy || !this.anyManaged() || st.curLayId < 0 || !st.channels.length) return
		const want = this.desired(st.srcA, this.programOf(st.srcV))
		const same = want.length === st.srcA.length && want.every((x) => st.srcA.includes(x))
		if (same) return
		// If the encoder keeps refusing a list, do not hammer it: retry the same list at
		// most every 10 s.
		const key = want.join(',')
		if (key === this.lastWant && Date.now() - this.lastWriteAt < 10000) return
		this.busy = true
		this.lastWant = key
		this.lastWriteAt = Date.now()
		try {
			await self.serial(() => self.lph.post(P.setLayout, { layId: Number(st.curLayId), srcA: want }))
			st.srcA = want
			self.checkFeedbacks('audio_tile', 'audio_in_mix', 'no_audio_in_mix')
		} catch (e) {
			self.log('warn', 'Applying audio modes failed: ' + e.message)
		} finally {
			this.busy = false
		}
	}
}

module.exports = { AudioFollow, MODES }
