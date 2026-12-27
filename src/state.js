// The single cache the whole module reads from. The poll loop writes it; the
// variables and feedbacks read it; the actions read it for their choices. The encoder
// pushes no events, so this is the only copy of its state.
const { VIDEO_SOURCES, AUDIO_SOURCES, SINGLE_LAYOUT_NAMES } = require('./api.js')

// After a start of our own the LinkPi's "not pushing" may just be late, or a gap while it
// sets the push up. The one rule for it: START_MS in any case, and START_SEEN_MS as long
// as it has not said once that it is pushing. That long the buttons show STOP, and every
// action goes by it.
const START_MS = 3000
const START_SEEN_MS = 5000

class State {
	constructor() {
		this.reachable = false

		// Push
		this.pushing = false
		this.duration = 0 // ms since the push started, as last reported
		this.durationAt = 0 // local time that report arrived, for the smooth clock
		this.speed = [] // kb/s per platform, in saved order
		this.platforms = [] // [{des, enable, path}]
		this.autorun = false

		// Mix
		this.layouts = [] // [{id, name}]
		this.curLayId = -1
		this.curLayName = ''
		this.srcV = [] // channel id per slot, "-1" for empty
		this.srcA = [] // channel ids in the audio mix
		this.layoutShapes = {} // layId -> [{x, y, w, h, index}], the encoder's slot geometry
		this.shapesRead = false // that file has been read (it may be empty)
		this.volume = [] // [{L, R}] per channel id, 0-96
		this.mixId = null // channel id of the mix (what is sent)
		this.lastSound = {} // channel id -> last time its level moved while above the noise floor
		this.volLast = {} // channel id -> its last level read, kept over a gap
		this.volMoved = {} // channel id -> last time its reported level changed at all
		this.inputOk = {} // channel id -> signal present, from enc.getInputState
		this.snapHash = {} // channel id -> hash of its last preview snapshot
		this.lastFrame = {} // channel id -> last time its snapshot changed
		this.sameFrame = {} // channel id -> last time its snapshot was compared and had not changed
		this.inputRead = false // enc.getInputState has been read

		// Input / system
		this.vi = [] // [{avalible, chnId, width, height, framerate, protocol, ...}] HDMI/SDI/VGA
		this.viProto = {} // chnId -> 'hdmi'/'sdi'/'vga', from get_vi_state.protocol
		this.channels = [] // [{id, name, type(vi/usb/net), enable, viIndex?, path?}] all input channels
		this.outputs = []
		this.outputsKnown = false // true once the encoder has answered get_output_confs
		this.cpu = 0
		this.mem = 0
		this.sessionRefused = false // the encoder takes logins but drops the session
		this.temp = 0
		this.deviceIp = '' // the address the module talks to, set from the form

		// Shape markers, so the UI can re-define when counts change.
		this.counts = { platforms: 0, layouts: 0, slots: 4, inputs: 0 } // slots 1-4 always exist, as empty ones
		this.inputsSig = '' // the input slugs and names, for re-publishing on change
		this.startedAt = 0 // when a start of our own was last taken by the LinkPi; 0 after a stop
		this.sentAt = 0 // the same, but kept until the LinkPi has taken a stop after it
		this.stoppedAt = 0 // when a stop of ours was last taken by the LinkPi
		this.stopUnseen = false // a stop of ours was taken, and the LinkPi has not said so yet
		this.stopEarly = false // and that stop came before its start was seen
		this.leftOn = null // targets still switched on in its list then: indexes, or 'all'
		this.pushSeenAt = 0 // when the LinkPi last said that it is pushing
		this.endedAt = {} // target index or 'all' -> when it was last seen going off air
		this.pushRead = false // the push state has been read since the LinkPi last answered
		this.confRead = false // and so has the Push list
		this.layoutReads = 0 // layouts read so far, to tell a fresh read from our own write
	}

	/** Forget everything read: another encoder. The object stays, as others hold it. */
	reset() {
		for (const k of Object.keys(this)) delete this[k]
		Object.assign(this, new State())
	}

	/** Whether it is known what is on air: until then no button says "ready". */
	pushKnown() {
		return !!this.reachable && this.pushRead && this.confRead && !this.confLost
	}

	/** The link was lost: what was on air then says nothing about now. */
	forgetPush() {
		// Nor about an older stop. One just taken still counts: the "pushing" read after a
		// short gap may be from before it, and the next PUSH waits to hear.
		if (Date.now() - this.stoppedAt > START_SEEN_MS) {
			this.leftOn = null
			this.stopUnseen = this.stopEarly = false
		}
		this.pushRead = false
		this.confRead = false
	}

	/** Whether our own start may still be settling, whatever the LinkPi says. */
	startSettling() {
		const age = Date.now() - this.startedAt
		return this.startedAt > 0 && (age <= START_MS || (age <= START_SEEN_MS && !(this.pushSeenAt > this.startedAt)))
	}

	/**
	 * The LinkPi took a stop of ours. Until it says once that it is not pushing, a "pushing"
	 * is from before, and `left` (targets that could not be switched off in its list) are
	 * not on air for anyone.
	 */
	stopTaken() {
		if (!this.leftBehind()) this.leftOn = null // too old to count any more
		// Stopped before its start was seen: a "not pushing" may then be from before the start.
		const unseen = this.sentAt > 0 && Date.now() - this.sentAt <= START_SEEN_MS && !(this.pushSeenAt > this.sentAt)
		this.stopEarly = unseen || (this.stopEarly && this.stopUnseen)
		this.startedAt = this.sentAt = 0
		this.stopUnseen = true
		this.stoppedAt = Date.now()
		this.pushing = false
	}

	/** These (indexes, or 'all') may still be switched on in the list, with any left before. */
	leaveOn(which) {
		this.leftOn = which === 'all' || this.leftOn === 'all' ? 'all' : [...(this.leftOn || []), ...which]
	}

	isLeft(i) {
		return this.leftOn === 'all' || !!this.leftOn?.includes(i)
	}

	/** The list was saved: only those of them that are still switched on in it are left. */
	leftSaved(url) {
		const still = url.map((t, i) => (t?.enable && this.isLeft(i) ? i : -1)).filter((i) => i >= 0)
		this.leftOn = still.length ? still : null
	}

	/** Targets a stop of ours just now left switched on in the LinkPi's list, if any. */
	leftBehind() {
		return this.leftOn && Date.now() - this.stoppedAt <= START_SEEN_MS ? this.leftOn : null
	}

	/** Run a change of the push state, noting which broadcasts it ended ('all': the push). */
	notingEnds(change) {
		const on = () => (this.pushing ? this.platforms.map((t) => !!t?.enable) : [])
		const was = on()
		const wasPushing = this.pushing
		change()
		const is = on()
		was.forEach((x, i) => {
			if (x && !is[i]) this.endedAt[i] = Date.now()
		})
		if (wasPushing && !this.pushing) this.endedAt.all = Date.now()
	}

	applyPushState(d, at = Date.now()) {
		this.pushRead = true
		if (d.pushing) this.stopEarly = false
		if (!d.pushing) {
			if (!this.stopEarly || at - this.stoppedAt > START_SEEN_MS) {
				this.stopUnseen = this.stopEarly = false
				this.leftOn = null
			}
		} else if (!this.stopUnseen || (this.startedAt > 0 && at - this.startedAt > START_SEEN_MS)) {
			this.stopUnseen = false
			this.pushSeenAt = at
		}
		const late = !d.pushing && this.pushing && this.startSettling()
		this.notingEnds(() => (this.pushing = !!d.pushing || late))
		this.duration = Number(d.duration) || 0
		this.durationAt = at
		this.speed = Array.isArray(d.speed) ? d.speed.map((n) => Number(n) || 0) : []
	}

	applyPushConf(d) {
		this.confRead = Array.isArray(d?.url)
		this.confLost = false // set when the list can no longer be read while the rest can
		this.notingEnds(() => (this.platforms = this.confRead ? d.url.map((t) => t || {}) : []))
		this.autorun = !!d?.autorun
		this.counts.platforms = this.platforms.length
	}

	applyLayouts(list) {
		this.layouts = Array.isArray(list) ? list.filter(Boolean) : []
		this.counts.layouts = this.layouts.length
	}

	/** The encoder's slot geometry per layout id, from its defLays.json. */
	applyLayoutShapes(list) {
		this.shapesRead = true
		this.layoutShapes = {}
		for (const l of Array.isArray(list) ? list : []) {
			const slots = (Array.isArray(l?.layouts) ? l.layouts : []).map((s) => s?.pos).filter(Boolean)
			if (slots.length) this.layoutShapes[Number(l.layId)] = slots
		}
	}

	/** Audio levels, [{L, R}] indexed by channel id. True when anything changed. */
	applyVolume(list) {
		const next = Array.isArray(list) ? list.map((v) => ({ L: Number(v?.L) || 0, R: Number(v?.R) || 0 })) : []
		const prev = this.volume || []
		const changed = JSON.stringify(next) !== JSON.stringify(prev)
		this.volume = next
		const now = Date.now()
		next.forEach((v, ch) => {
			// When a stream dies the encoder keeps reporting its last level, unchanged.
			// Real sound always moves, so only a level that moved counts as sound.
			const p = this.volLast[ch]
			this.volLast[ch] = v
			// The first level ever read is no movement: it may be that last one.
			const moved = !!p && (p.L !== v.L || p.R !== v.R)
			if (moved || !this.volMoved[ch]) this.volMoved[ch] = now
			if (moved && (v.L >= State.ALIVE_FROM || v.R >= State.ALIVE_FROM)) this.lastSound[ch] = now
		})
		return changed
	}

	/** The encoder has reported the same non-zero level for a while: a dead stream's last reading. */
	isFrozen(ch) {
		const v = this.volume[ch]
		if (!v || (!v.L && !v.R)) return false
		return Date.now() - (this.volMoved[ch] || 0) > State.FROZEN_MS
	}

	/** Signal flags from the web page's enc.getInputState (HDMI/SDI and USB camera). */
	applyInputState(list) {
		this.inputOk = {}
		for (const i of Array.isArray(list) ? list : []) if (i && i.chnId != null) this.inputOk[i.chnId] = !!i.avalible
		if (Array.isArray(list)) this.inputRead = true
	}

	/** The signal flags stopped coming: HDMI/SDI go by get_vi_state again, USB is not known. */
	forgetInputState() {
		this.inputOk = {}
		this.inputRead = false
	}

	/**
	 * Whether an input is bringing a picture in. HDMI/SDI and the USB camera say so
	 * themselves. A network input does not, so it counts as live when it is
	 * enabled and its sound moved within the last few seconds (a silent stream
	 * therefore reads as no signal). A colour key or an image is there whenever it
	 * is enabled.
	 */
	hasSignal(id) {
		const ch = this.channelById(id)
		if (!ch || !ch.enable) return false
		if (ch.type === 'vi') return this.inputOk[ch.id] ?? !!(this.viByChn(ch.id) || {}).avalible
		if (ch.type === 'usb') return !!this.inputOk[ch.id]
		if (ch.type === 'net') {
			const now = Date.now()
			return now - (this.lastFrame[ch.id] || 0) < State.SIGNAL_HOLD_MS || now - (this.lastSound[ch.id] || 0) < State.SIGNAL_HOLD_MS
		}
		return true
	}

	/**
	 * A fresh preview snapshot of an input (its hash). Without a signal the encoder
	 * keeps drawing the same "NO SIGNAL" frame, so a snapshot that changes means
	 * pictures are arriving. The first one seen only sets the baseline.
	 */
	applySnap(id, hash) {
		const prev = this.snapHash[id]
		this.snapHash[id] = hash
		if (prev === undefined) return
		if (prev !== hash) this.lastFrame[id] = Date.now()
		else this.sameFrame[id] = Date.now()
	}

	/**
	 * What is wrong with an input, in a word or two for a button: OFF (switched off on
	 * the encoder), NO SIGNAL, or '' when it is fine or not known yet. A network input
	 * only shows that its picture stands still and it is silent, which a still slide
	 * does too, so there it says NO SIGNAL? with a question mark.
	 */
	inputAlert(id) {
		const ch = this.channelById(id)
		if (!ch) return ''
		if (!ch.enable) return 'OFF'
		if (this.hasSignal(id)) return ''
		if (ch.type === 'vi') return this.inputOk[ch.id] !== undefined || this.viByChn(ch.id) ? 'NO SIGNAL' : ''
		if (ch.type === 'usb') return this.inputRead ? 'NO SIGNAL' : ''
		if (ch.type === 'net') return Date.now() - (this.sameFrame[ch.id] || 0) < State.SNAP_FRESH_MS ? 'NO SIGNAL?' : ''
		return ''
	}

	/** Whether a channel can carry sound (a colour key or a still image cannot). */
	static hasAudio(c) {
		return !['colorkey', 'image'].includes(String(c.type || '').toLowerCase())
	}

	/**
	 * Whether a layout id is the encoder's single, full-screen picture: true, false,
	 * or null while it cannot be told yet (the layout list not read yet).
	 */
	isSingleLayout(id) {
		const shape = this.layoutShapes[Number(id)]
		if (shape) return shape.length === 1
		const l = this.layouts.find((x) => Number(x.id) === Number(id))
		const name = l ? l.name : Number(id) === this.curLayId ? this.curLayName : ''
		if (!name) return null
		return SINGLE_LAYOUT_NAMES.includes(name) || /single|单/i.test(name)
	}

	/**
	 * How many slots the current layout shows. Null while that is not known yet: the
	 * LinkPi lists old sources past them, which must not pass for being on screen.
	 */
	slotsShown() {
		const shape = this.layoutShapes[this.curLayId]
		if (shape) return shape.length
		if (this.isSingleLayout(this.curLayId) === true) return 1
		return this.shapesRead ? this.srcV.length : null
	}

	applyLayout(d) {
		this.layoutReads += 1
		this.srcV = Array.isArray(d.srcV) ? d.srcV.map((id) => (id == null || id === '' ? '-1' : String(id))) : []
		this.srcA = Array.isArray(d.srcA) ? d.srcA.map(String) : []
		const id = Number(d.curLayId ?? -1)
		this.curLayId = Number.isFinite(id) ? id : -1
		this.curLayName = d.curLayName || ''
		this.counts.slots = Math.max(this.counts.slots || 0, this.srcV.length, 4)
	}

	/** What the mix shows is not known (any more): no layout name, every slot empty. */
	forgetLayout() {
		this.srcV = []
		this.srcA = []
		this.curLayId = -1
		this.curLayName = ''
	}

	applyVi(list) {
		this.vi = Array.isArray(list) ? list : []
		// Cache each video input's physical interface (HDMI/SDI/VGA) by channel id.
		// get_enc_confs reports every such input only as type "vi"; get_vi_state's
		// "protocol" is the one place the encoder names the actual interface, and it is
		// present even with no signal. The cache lets applyChannels pick hdmi_/sdi_/
		// vga_ prefixes correctly on any ENC model, not just HDMI encoders.
		for (const v of this.vi) {
			if (v && v.chnId != null && v.protocol) this.viProto[v.chnId] = String(v.protocol).toLowerCase()
		}
		// Firmware without chnId: the entries follow the HDMI/SDI channels in id order.
		if (this.rawChannels && this.vi.length && !this.vi.some((v) => v && v.chnId != null)) {
			const ports = this.rawChannels.filter((c) => c && c.type === 'vi').sort((a, b) => a.id - b.id)
			this.vi.forEach((v, i) => {
				if (v && v.protocol && ports[i]) this.viProto[ports[i].id] = String(v.protocol).toLowerCase()
			})
		}
		// The channel list was read first (the reads run side by side): name its HDMI/SDI
		// inputs again now that their interfaces are known, so the ids settle at once.
		const proto = JSON.stringify(this.viProto)
		if (this.rawChannels && proto !== this.protoSeen) {
			this.protoSeen = proto
			this.applyChannels(this.rawChannels)
		}
	}

	/**
	 * The HDMI/SDI (vi) state for a channel, matched by its chnId rather than by
	 * array position, so encoders with several HDMI inputs (ENC2/4/5/9) map correctly.
	 */
	viByChn(id) {
		const hit = this.vi.find((v) => v && v.chnId != null && String(v.chnId) === String(id))
		if (hit || this.vi.some((v) => v && v.chnId != null)) return hit
		// Firmware that leaves chnId out (the manual does not list it): the entries
		// follow the HDMI/SDI inputs in channel order.
		const ports = this.channels.filter((c) => c.viIndex)
		const i = ports.findIndex((c) => c.id === id)
		return i >= 0 ? this.vi[i] : undefined
	}

	/**
	 * The stable id prefix for a channel. The documented types are vi/usb/net/mix;
	 * newer firmware adds overlay types (colorKey/image); any unknown type still gets
	 * a prefix slugified from its own name, so a future ENC model keeps working. A
	 * "vi" channel resolves to its real interface (hdmi/sdi/vga) via get_vi_state,
	 * falling back to a keyword in the channel name, then hdmi.
	 */
	channelPrefix(c) {
		if (c.type === 'vi') {
			const proto = this.viProto[c.id]
			const pm = proto && proto.match(/^(hdmi|sdi|vga|cvbs|dp)/)
			if (pm) return pm[1]
			const m = String(c.name || '').toLowerCase().match(/hdmi|sdi|vga|cvbs|dp/)
			if (m) return m[0]
			return 'hdmi'
		}
		return State.TYPE_PREFIX[c.type] || String(c.type || 'input').toLowerCase().replace(/[^a-z0-9]+/g, '') || 'input'
	}

	applyChannels(list) {
		if (Array.isArray(list)) list = list.filter(Boolean)
		this.rawChannels = list
		this.protoSeen = JSON.stringify(this.viProto)
		// Keep every channel (including the disabled ones — the encoder keeps a disabled
		// channel in the list, so its slot never collapses) except the mix, sorted by
		// the encoder's own channel id. That id is a permanent slot (the list has gaps, e.g.
		// no id 6), so numbering by it is stable: clearing or disabling one input never
		// renumbers the others.
		const chans = (Array.isArray(list) ? list.filter((c) => c.type !== 'mix') : []).sort((a, b) => a.id - b.id)
		// The mix is the picture and sound that are sent; its id indexes its level.
		const mix = Array.isArray(list) ? list.find((c) => c.type === 'mix') : null
		this.mixId = mix ? Number(mix.id) : null
		this.mixEnabled = mix ? !!mix.enable : null
		// Kept apart from the inputs; a target that follows the Cut sends it.
		this.mixChannel = mix ? { enable: !!mix.enable, enable2: mix.enable2, vcodec: (mix.encv && mix.encv.codec) || 'close', acodec: (mix.enca && mix.enca.codec) || 'close' } : null
		// A stable, human id per input: a type prefix plus a per-type ordinal taken in
		// channel-id order. The first HDMI is always hdmi_in_1, the second net is always
		// net_2, and so on — so a button bound to $(...:net_2_signal) keeps pointing at
		// the same physical input even when another input is added, removed or disabled.
		const counters = {}
		this.channels = chans.map((c) => {
			const prefix = this.channelPrefix(c)
			counters[prefix] = (counters[prefix] || 0) + 1
			// A video port (HDMI, SDI...) says "in" in its slug, as the outputs say "out":
			// hdmi_in_1 against hdmi_out_1. USB and network inputs have no output twin.
			const n = counters[prefix]
			const key = c.type === 'vi' ? `${prefix}_in` : prefix
			const entry = { id: c.id, name: c.name, type: c.type, enable: !!c.enable, enable2: c.enable2, kind: prefix, key, n, slug: `${key}_${n}` }
			// Codecs tell whether a channel is actually encoding; a push of a channel
			// whose video or audio codec is "close" carries nothing (the encoder rejects a
			// silent RTMP push), so the feedbacks read these to warn on the button.
			entry.vcodec = (c.encv && c.encv.codec) || 'close'
			entry.acodec = (c.enca && c.enca.codec) || 'close'
			if (c.type === 'vi') entry.viIndex = true // marks an HDMI/SDI channel (state read by chnId)
			if (c.net && c.net.path) entry.path = c.net.path
			return entry
		})
		// A video input port is always named from its kind and place, whatever name the
		// encoder gives it ("HDMI", "HDMI2", "SDI-1", one typed by hand, or none): "HDMI In",
		// numbered when the encoder has more than one of the kind (HDMI In 1, HDMI In 2,
		// SDI In 1). So it is never mistaken for an output (HDMI Out) and reads the same
		// on every model. The encoder's own name stays in boxName. A USB or network input
		// has no output twin and keeps the encoder's name (USBCam, Net1), or its kind and
		// number if the encoder gives none.
		const ofKind = {}
		for (const c of this.channels) if (c.viIndex) ofKind[c.kind] = (ofKind[c.kind] || 0) + 1
		for (const c of this.channels) {
			c.boxName = c.name
			const kind = c.kind.toUpperCase()
			if (c.viIndex) c.name = ofKind[c.kind] > 1 ? `${kind} In ${c.n}` : `${kind} In`
			else if (!String(c.name || '').trim()) c.name = `${kind} ${c.n}`
		}
		// Two inputs with one name could not be told apart on a button, nor by a reader of
		// the variables (a tally): such names get the input's kind and number added.
		const same = {}
		for (const c of this.channels) same[c.name] = (same[c.name] || 0) + 1
		const used = new Set(Object.keys(same).filter((k) => same[k] === 1))
		for (const c of this.channels) {
			if (same[c.name] === 1) continue
			const base = `${c.name} (${c.kind.toUpperCase()} ${c.n})`
			let name = base
			for (let k = 2; used.has(name); k++) name = `${base} ${k}`
			used.add(name)
			c.name = name
		}
		this.counts.inputs = this.channels.length
		// So the UI re-publishes when the set of input slugs changes, not only its size.
		this.inputsSig = this.channels.map((c) => `${c.slug}=${c.name}`).join(',')
	}

	/**
	 * The encoder's video outputs from get_output_confs: { output: {...}, output2: {...} }.
	 * Kept in key order with a label from the port type (HDMI / VGA), numbered only
	 * when an encoder has two of the same kind (ENC4 has two HDMI outputs).
	 */
	applyOutputs(d) {
		if (!d || typeof d !== 'object') return
		const keys = Object.keys(d)
			.filter((k) => /^output\d*$/.test(k) && d[k] && typeof d[k] === 'object')
			.sort((a, b) => (Number(a.slice(6)) || 1) - (Number(b.slice(6)) || 1))
		// The encoder returns only output and output2, both from the Mix channel (LinkPi's
		// link/api/output.php). "type" is the port: hdmi or vga — or dvi, which is the
		// HDMI port switched to DVI mode in the LinkPi's output settings. It is counted
		// as HDMI, so that switch never renames the output or its variables.
		this.outputsKnown = true
		const list = keys.map((key) => {
			const o = d[key]
			const mode = String(o.type || (key === 'output' ? 'hdmi' : 'vga')).toLowerCase()
			return {
				key,
				mode,
				type: mode === 'dvi' ? 'hdmi' : mode,
				enable: !!o.enable,
				src: o.src == null ? null : String(o.src),
				resolution: String(o.output || ''),
				lowLatency: !!o.lowLatency,
				raw: o,
			}
		})
		const kinds = {}
		for (const o of list) kinds[o.type] = (kinds[o.type] || 0) + 1
		const seen = {}
		for (const o of list) {
			seen[o.type] = (seen[o.type] || 0) + 1
			const name = o.type.toUpperCase()
			o.label = kinds[o.type] > 1 ? `${name} Out ${seen[o.type]}` : `${name} Out`
			// Variable key, always numbered so it reads the same on every model: hdmi_out_1.
			o.slug = `${o.type}_out_${seen[o.type]}`
		}
		this.outputs = list
	}

	/** The outputs a picture can be routed to; before the first read, the one HDMI output. */
	outputChoices() {
		// Before the first read, the one HDMI output every ENC with an output has.
		// After it, exactly what the encoder reports — none on a model without an output.
		if (!this.outputsKnown) return [{ id: 'output', label: 'HDMI Out' }]
		return this.outputs.map((o) => ({ id: o.key, label: o.label }))
	}

	/** What a video output can show: the Mix first, then every input. */
	outputSources() {
		const mix = this.mixId != null ? [{ id: String(this.mixId), label: 'Mix' }] : []
		return [...mix, ...this.videoSources()]
	}

	outputByKey(key) {
		return this.outputs.find((o) => o.key === key) || null
	}

	applySys(d) {
		if (!d) return
		this.cpu = Number(d.cpu ?? d.cpu_usage ?? 0)
		this.mem = Number(d.mem ?? d.memory ?? 0)
		this.temp = Number(d.temp ?? d.temperature ?? 0)
	}

	/** A source's name for display: the Mix (kept out of channels) or the input's own name. */
	sourceName(id) {
		if (this.mixId != null && String(id) === String(this.mixId)) return 'Mix'
		return this.channelById(id)?.name
	}

	/** The input channel a push source id points at, or undefined for "close". */
	channelById(id) {
		if (id === 'close' || id == null) return undefined
		return this.channels.find((c) => String(c.id) === String(id))
	}

	/**
	 * How many inputs of each kind the encoder reports, from its own channel list:
	 * { hdmi: 2, sdi: 1, usb: 1, net: 4, ... }. HDMI and SDI are told apart by
	 * get_vi_state, so this holds for any ENC model.
	 */
	inputCounts() {
		const counts = {}
		for (const c of this.channels) counts[c.kind] = (counts[c.kind] || 0) + 1
		return counts
	}

	/** Per kind, the key its variables use: hdmi_in for a video port, net for a network input. */
	inputKeys() {
		const keys = {}
		for (const c of this.channels) keys[c.kind] = c.key
		return keys
	}

	/** inputCounts() as one line, e.g. "2 HDMI · 1 SDI · 4 NET". */
	inputSummary() {
		return Object.entries(this.inputCounts())
			.map(([k, n]) => `${n} ${k.toUpperCase()}`)
			.join(' · ')
	}

	/**
	 * The video sources the mix can show: the encoder's own channels, by id and name.
	 * Read from the encoder rather than a fixed list, so a model with two HDMI inputs
	 * offers both under the names the encoder gives them. Before the first poll it
	 * falls back to the ENC1 list.
	 */
	videoSources() {
		if (!this.channels.length) return VIDEO_SOURCES.filter((s) => s.id !== '-1')
		return this.channels.map((c) => ({ id: String(c.id), label: c.name }))
	}

	/**
	 * Audio sources for the mix: the encoder's line and USB-mic inputs, then every
	 * channel that can carry sound (not a colour key or a still image).
	 */
	audioSources() {
		const boxInputs = AUDIO_SOURCES.filter((s) => !/^\d+$/.test(s.id))
		if (!this.channels.length) return [...boxInputs, ...AUDIO_SOURCES.filter((s) => /^\d+$/.test(s.id) && !/colorkey|image|file/i.test(s.label))]
		return [...boxInputs, ...this.channels.filter((c) => State.hasAudio(c)).map((c) => ({ id: String(c.id), label: c.name }))]
	}

	/** The level meters on offer: the mix that is sent, then each channel with sound. */
	meterSources() {
		// Before the LinkPi is read, offer the usual ids so saved meter buttons stay valid.
		if (!this.channels.length) return [{ id: 'mix', label: 'MIX OUT' }, ...AUDIO_SOURCES.filter((s) => /^\d+$/.test(s.id) && !/colorkey|image|file/i.test(s.label))]
		const out = []
		if (this.mixId != null) out.push({ id: 'mix', label: 'MIX OUT' })
		for (const c of this.channels) if (State.hasAudio(c)) out.push({ id: String(c.id), label: c.name })
		return out
	}

	/**
	 * The channel ids on screen in the mix: the current layout's slots, ignoring
	 * any extra entries past its slot count and the empty ones.
	 */
	visibleSources() {
		const n = this.slotsShown() ?? 0
		// A switched-off input left in a slot draws nothing there, so it is not seen.
		return this.srcV.slice(0, n).filter((s) => s !== '-1' && this.channelById(s)?.enable !== false)
	}

	/**
	 * A short name for a source, to fit inside a small layout slot. The small letters
	 * drawn there are A-Z and 0-9 only: an input named in another script goes by its kind
	 * and number (NET1), never by nothing, which would draw its slot as empty.
	 */
	shortSourceName(id) {
		const s = String(id)
		if (s === '-1') return ''
		const name = this.mixSourceLabel(s).toUpperCase()
		const known = { USBCAM: 'USB', COLORKEY: 'KEY', IMAGE: 'IMG', FILE: 'FILE' }
		if (known[name]) return known[name]
		const ch = this.channelById(s)
		const plain = name.replace(/[^A-Z0-9-]/g, '')
		const other = /\p{L}/u.test(name.replace(/[A-Z]/g, ''))
		return (!other && /[A-Z0-9]/.test(plain) && plain) || (ch ? `${ch.kind}${ch.n}`.toUpperCase() : s)
	}

	/** A mix source id (video slot or audio entry) as a readable name. */
	mixSourceLabel(id) {
		const s = String(id)
		if (s === '-1') return 'none'
		const encoder = AUDIO_SOURCES.find((a) => a.id === s && !/^\d+$/.test(a.id))
		if (encoder) return encoder.label
		const ch = this.channelById(s)
		return ch ? ch.name : s
	}

	/** A push source id as a readable name (the channel's, or the word "close"). */
	sourceLabel(id) {
		if (id === 'close' || id == null) return 'close'
		const ch = this.channelById(id)
		return ch ? ch.name : String(id)
	}

	/**
	 * Whether a platform would carry audio: its audio source must be set and the
	 * channel it names must actually be encoding audio. A push with no audio is
	 * refused by the encoder, so a false here is the warning the start button shows.
	 */
	platformHasAudio(p) {
		if (!p || p.srcA === 'close' || p.srcA === null) return false
		if (p.srcA === undefined) return true // the firmware does not say: no warning
		const ch = this.pushSource(p.srcA)
		return !!ch && this.encodes(ch, p) && !!ch.acodec && ch.acodec !== 'close'
	}

	/** Whether a platform would carry video (its video source is encoding). */
	platformHasVideo(p) {
		if (!p || p.srcV === 'close' || p.srcV === null) return false
		if (p.srcV === undefined) return true
		const ch = this.pushSource(p.srcV)
		return !!ch && this.encodes(ch, p) && !!ch.vcodec && ch.vcodec !== 'close'
	}

	/**
	 * Whether the stream of the channel this target sends is switched on: `enable` is the
	 * channel's master switch, and the sub stream has one of its own as well.
	 */
	encodes(ch, p) {
		return ch.enable !== false && (p.stream !== 'sub' || ch.enable2 !== false)
	}

	/** The channel a push sends: an input, or the Mix for a target that follows the Cut. */
	pushSource(id) {
		if (this.mixId != null && id != null && String(id) === String(this.mixId)) return this.mixChannel || undefined
		return this.channelById(id)
	}

	/** Milliseconds live, counted locally so the clock ticks between polls. */
	elapsedMs() {
		if (!this.pushing) return 0
		return this.duration + (Date.now() - this.durationAt)
	}

	countsSignature() {
		const c = this.counts
		// inputsSig is included so renaming the set of input slugs (e.g. a different encoder
		// model with two HDMI) re-publishes the variable and feedback definitions.
		return `${c.platforms}/${c.layouts}/${c.slots}/${c.inputs}/${this.inputsSig || ''}/${this.layouts.map((l) => l && l.name).join(',')}/${this.mixId}/${Object.keys(this.layoutShapes).join(',')}/${this.outputsKnown ? this.outputs.map((o) => o.label).join(',') : '?'}`
	}
}

// Encoder channel type -> the stable variable/id prefix shown to the operator, for the
// non-"vi" types. "vi" is resolved per channel in channelPrefix() because one vi type
// covers HDMI/SDI/VGA and only get_vi_state names the actual interface. Unknown types
// (a future ENC model) fall through to a slug of the type name.
State.TYPE_PREFIX = { usb: 'usb', net: 'net', colorKey: 'colorkey', image: 'image' }
// Audio level (encoder 0-96 scale) above which a channel counts as carrying sound,
// and how long after its last sound a network input still counts as live.
State.ALIVE_FROM = 12
State.SIGNAL_HOLD_MS = 5000
// How long a compared snapshot still says something about now (one is taken every 2 s).
State.SNAP_FRESH_MS = 10000
// A level that has not changed at all for this long is a frozen last reading.
State.FROZEN_MS = 3000

module.exports = { State }
