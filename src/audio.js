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
		if (this.self.encoderKnown === false) return null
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
		// The modes belong to one encoder: not used until it is known to be that one.
		if (this.self.encoderKnown === false) return false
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
		if (same) {
			// Taken: seen in a read made after the write (not in our own copy of it).
			// The next correction, even to the same list, starts afresh.
			if (st.layoutReads !== this.readsAtWrite) {
				this.tries = 0
				this.lastWant = null
			}
			return
		}
		// If the encoder keeps refusing a list, do not hammer it: retry the same list at
		// most every 10 s.
		const key = want.join(',')
		if (key === this.lastWant && Date.now() - this.lastWriteAt < 10000) return
		// The encoder keeps answering with another list (it may drop a source it does not
		// have): after three tries leave it, rather than rewrite the layout every 10 s.
		this.tries = key === this.lastWant ? (this.tries || 0) + 1 : 1
		if (this.tries > 3) {
			if (this.tries === 4) self.log('warn', `The LinkPi does not keep the audio list [${key}]; audio modes left as the LinkPi has them`)
			return
		}
		this.busy = true
		this.lastWant = key
		this.lastWriteAt = Date.now()
		try {
			// Inside the write queue, from a fresh read: a Cut or layout recall queued
			// before this has changed the layout, and the cached one would put it back.
			const wrote = await self.serial(async () => {
				const cur = await self.lph.get(P.layout)
				const srcA = Array.isArray(cur.srcA) ? cur.srcA.map(String) : []
				const srcV = Array.isArray(cur.srcV) ? cur.srcV.map(String) : []
				const now = this.desired(srcA, this.programOf(srcV))
				if (now.length === srcA.length && now.every((x) => srcA.includes(x))) return srcA
				await self.lph.post(P.setLayout, { layId: Number(cur.curLayId), srcA: now })
				return now
			})
			st.srcA = wrote
			this.readsAtWrite = st.layoutReads
			self.checkFeedbacks('audio_tile', 'audio_in_mix', 'no_audio_in_mix')
		} catch (e) {
			self.log('warn', 'Applying audio modes failed: ' + e.message)
		} finally {
			this.busy = false
		}
	}
}

module.exports = { AudioFollow, MODES }
