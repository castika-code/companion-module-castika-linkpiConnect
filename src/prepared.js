// The layout prepared on the encoder. Layouts and what goes in each slot are set on
// the encoder itself; Companion only cuts single sources and brings that one prepared
// layout back. Recalling a layout nobody arranged would put the wrong picture on
// air, so there is no button per layout.
//
// Whenever the encoder is seen on a multi-picture layout, that layout and its slots
// are remembered (kept in a hidden config field, so a restart keeps them). A cut
// to a single source changes slot 1; the recall puts the remembered slots back.
class Prepared {
	constructor(self) {
		this.self = self
	}

	/** { layId, srcV } or null when no multi-picture layout has been seen yet. */
	get() {
		if (this.self.encoderKnown === false) return null // may be another encoder's
		try {
			const p = JSON.parse(this.self.config?.prepared_layout || 'null')
			if (!p || !Number.isInteger(p.layId) || !Array.isArray(p.srcV)) return null
			// A single picture is never a prepared layout (one saved by mistake is ignored).
			return this.self.state.isSingleLayout(p.layId) === true ? null : p
		} catch {
			return null
		}
	}

	/** After a poll: remember the encoder's layout if it is a multi-picture one. */
	observe() {
		if (this.self.encoderKnown === false) return
		const s = this.self.state
		// Only a layout known to be multi-picture; unknown (lists not read yet) waits.
		if (!(s.curLayId >= 0) || s.isSingleLayout(s.curLayId) !== false) return
		const n = s.slotsShown()
		if (n === null) return
		const want = { layId: s.curLayId, srcV: s.srcV.slice(0, n).map(String) }
		const cur = this.get()
		if (cur && cur.layId === want.layId && cur.srcV.join(',') === want.srcV.join(',')) return
		this.self.config.prepared_layout = JSON.stringify(want)
		this.self.persistConfig()
		this.self.log('info', `Prepared layout: ${s.curLayName || want.layId} [${want.srcV.join(', ')}]`)
	}

	/** A slot set by an action while a single picture is on air: it belongs to that layout. */
	setSlot(i, source) {
		const p = this.get()
		if (!p || i >= p.srcV.length || p.srcV[i] === source) return
		p.srcV[i] = source
		this.self.config.prepared_layout = JSON.stringify(p)
		this.self.persistConfig()
	}

	/** The layout's name as the encoder gives it. */
	name(p = this.get()) {
		if (!p) return ''
		const l = this.self.state.layouts.find((x) => Number(x.id) === p.layId)
		return l ? l.name : String(p.layId)
	}
}

module.exports = { Prepared }
