// Feedbacks. Each reads only the cached state and sets a button style. Colours
// follow one broadcast scheme (see colors.js): red live, orange connecting or a
// problem, green armed/standby, black off. The two advanced ones at the top drive
// the push buttons whole — colour, the PUSH/STOP label and the blinking.
const { WHITE, BLACK, GREY, GREEN, RED, ORANGE, YELLOW } = require('./colors.js')
const { drawMeter, drawLayout } = require('./draw.js')
const { TARGET_SLOTS } = require('./config.js')

// Every form slot, even before the LinkPi is read (see actions.js).
function platformChoices(self) {
	const n = Math.max(self.state.platforms.length, TARGET_SLOTS)
	return Array.from({ length: n }, (_, i) => ({ id: i, label: self.targetLabel(i) }))
}
function inputChoices(self) {
	// Keyed by the encoder channel id (permanent slot), so the picked input is stable.
	const ch = self.state.channels
	return ch.length ? ch.map((c) => ({ id: c.id, label: c.name })) : [{ id: 0, label: 'HDMI In' }]
}
function layoutChoices(state) {
	return state.layouts.map((l) => ({ id: l.id, label: l.name }))
}
function slotChoices(state) {
	const n = Math.max(state.counts.slots, 1)
	return Array.from({ length: n }, (_, i) => ({ id: i, label: `Slot ${i + 1}` }))
}

function getFeedbacks(self) {
	const state = self.state
	const fb = {}

	// ---- Push: the animated buttons ----
	fb.push_state_style = {
		type: 'advanced',
		name: 'Push: State color (IDLE black / CONN orange / LIVE blinking red)',
		description: 'Black when idle, grey text when the LinkPi does not answer, orange while connecting, slow red blink when live, a fast orange flash when the push has stalled.',
		affectedProperties: ['bgcolor', 'color'],
		options: [],
		callback: () => {
			if (!state.pushing) return { bgcolor: BLACK, color: WHITE }
			if (!state.reachable || !state.pushRead) return { bgcolor: BLACK, color: GREY } // as last seen
			return { bgcolor: self.blink.color(undefined, state.speed.reduce((a, b) => a + b, 0)), color: WHITE }
		},
	}
	fb.push_all_tile = {
		type: 'advanced',
		name: 'Push: PUSH ALL / STOP ALL button (label and color)',
		description:
			'Green PUSH ALL: ready, a press sends every target in use. Greyed out: no target is in use, or the LinkPi has not said yet what is on air. Grey STOP ALL: on air when last seen, the LinkPi does not answer; a press still stops. STOP ALL with a slow red blink: on air, a press ends every broadcast. A fast orange flash: on air but no data.',
		affectedProperties: ['text', 'color', 'bgcolor'],
		options: [],
		callback: () => {
			if (state.pushing) {
				// Not answering: on air when last seen. A press still stops.
				if (!state.reachable || !state.pushRead) return { bgcolor: BLACK, color: GREY, text: 'STOP\\nALL' }
				return { bgcolor: self.blink.color(undefined, state.speed.reduce((a, b) => a + b, 0)), color: WHITE, text: 'STOP\\nALL' }
			}
			const ready = state.pushKnown() && state.platforms.some((p, i) => self.targetInUse(i))
			return ready ? { bgcolor: GREEN, color: WHITE, text: 'PUSH\\nALL' } : { bgcolor: BLACK, color: GREY, text: 'PUSH\\nALL' }
		},
	}
	fb.target_tile = {
		type: 'advanced',
		name: 'Push: Target button (PUSH/STOP label and color)',
		description:
			'Greyed out name: not in use in the connection settings (never sent; if it is on air all the same it shows STOP and can be stopped). Grey STOP: on air when last seen, the LinkPi does not answer; a press still stops. Grey PUSH: the LinkPi has not said yet what is on air. Green PUSH: in use, ready. STOP with a slow red blink: on air. STOP with a fast orange flash: on air but no data (stalled).',
		affectedProperties: ['text', 'color', 'bgcolor'],
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (f) => {
			const i = Number(f.options.platform)
			const p = state.platforms[i] || {}
			const name = self.targetLabel(i)
			const onAir = p.enable && state.pushing
			// Out of use in the form (or no URL): locked, greyed out, never sent. On air all the
			// same (taken out of use since, or started on the LinkPi): shown, and can be stopped.
			if (!onAir && !self.targetInUse(i)) return { bgcolor: BLACK, color: GREY, text: name }
			// The LinkPi, or its Push list, does not answer: on air when last seen. A press still stops.
			if (onAir && !state.pushKnown()) return { bgcolor: BLACK, color: GREY, text: `STOP\\n${name}` }
			if (!onAir && !state.pushKnown()) return { bgcolor: BLACK, color: GREY, text: `PUSH\\n${name}` }
			// In use and not on air: ready to go.
			if (!onAir) return { bgcolor: GREEN, color: WHITE, text: `PUSH\\n${name}` }
			const kbps = state.speed[i] || 0
			return { bgcolor: self.blink.color(i, kbps), color: WHITE, text: `STOP\\n${name}\\n${kbps} kb/s` }
		},
	}

	// ---- Push: single conditions, for building your own buttons ----
	fb.push_pushing = {
		type: 'boolean',
		name: 'Push: Pushing',
		defaultStyle: { bgcolor: RED, color: WHITE },
		options: [],
		callback: () => state.pushing,
	}
	fb.push_live = {
		type: 'boolean',
		name: 'Push: Live (data flowing)',
		defaultStyle: { bgcolor: RED, color: WHITE },
		options: [],
		callback: () => state.pushing && state.speed.reduce((a, b) => a + b, 0) > 0,
	}
	fb.push_connecting = {
		type: 'boolean',
		name: 'Push: Connecting (started, no data yet)',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [],
		callback: () => state.pushing && state.speed.reduce((a, b) => a + b, 0) === 0,
	}
	fb.platform_flowing = {
		type: 'boolean',
		name: 'Push: Target flowing',
		defaultStyle: { bgcolor: RED, color: WHITE },
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (f) => (state.speed[Number(f.options.platform)] || 0) > 0,
	}
	fb.platform_stalled = {
		type: 'boolean',
		name: 'Push: Target stalled',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (f) => {
			const i = Number(f.options.platform)
			const p = state.platforms[i]
			return state.pushing && !!p && !!p.enable && (state.speed[i] || 0) === 0
		},
	}
	fb.platform_enabled = {
		type: 'boolean',
		name: 'Push: Target enabled (armed)',
		defaultStyle: { bgcolor: GREEN, color: WHITE },
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (f) => !!(state.platforms[Number(f.options.platform)] || {}).enable,
	}
	fb.platform_low_bitrate = {
		type: 'boolean',
		name: 'Push: Target bitrate below threshold (flowing but low)',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [
			{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 },
			{ type: 'number', id: 'threshold', label: 'Under (kb/s)', default: 1000, min: 0, max: 100000 },
		],
		callback: (f) => {
			const kbps = state.speed[Number(f.options.platform)] || 0
			// Only warn while data is actually flowing: 0 is "stalled", handled by its
			// own feedback, not "low".
			return kbps > 0 && kbps < Number(f.options.threshold)
		},
	}
	fb.push_low_bitrate = {
		type: 'boolean',
		name: 'Push: Total bitrate below threshold (flowing but low)',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'number', id: 'threshold', label: 'Under (kb/s)', default: 2000, min: 0, max: 200000 }],
		callback: (f) => {
			const total = state.speed.reduce((a, b) => a + b, 0)
			return total > 0 && total < Number(f.options.threshold)
		},
	}
	fb.push_no_audio = {
		type: 'boolean',
		name: 'Push: Target has no audio (push will fail)',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (f) => {
			const p = state.platforms[Number(f.options.platform)]
			return !!p && !state.platformHasAudio(p)
		},
	}
	fb.push_no_video = {
		type: 'boolean',
		name: 'Push: Target has no video',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (f) => {
			const p = state.platforms[Number(f.options.platform)]
			return !!p && !state.platformHasVideo(p)
		},
	}

	// ---- HDMI output ----
	fb.output_source = {
		type: 'boolean',
		name: 'HDMI Output: Source is on output',
		description: 'True while the output is on and shows this source.',
		defaultStyle: { bgcolor: YELLOW, color: BLACK },
		options: [
			{ type: 'dropdown', id: 'output', label: 'Output', choices: state.outputChoices(), default: state.outputChoices()[0]?.id ?? 'output' },
			{ type: 'dropdown', id: 'source', label: 'Source', choices: state.outputSources(), default: state.outputSources()[0]?.id ?? '0' },
		],
		callback: (f) => {
			const o = state.outputByKey(String(f.options.output))
			return !!o && o.enable && o.src === String(f.options.source)
		},
	}

	// ---- Inputs / device ----
	fb.input_signal = {
		type: 'boolean',
		name: 'Input: No signal',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'dropdown', id: 'input', label: 'Input', choices: inputChoices(self), default: 0 }],
		callback: (f) => {
			const ch = state.channelById(f.options.input)
			if (ch && ch.type === 'vi' && ch.viIndex != null) return !(state.viByChn(ch.id) || {}).avalible
			return false
		},
	}
	fb.device_reachable = {
		type: 'boolean',
		name: 'Device: Unreachable',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [],
		callback: () => !state.reachable,
	}

	fb.cpu_high = {
		type: 'boolean',
		name: 'System: CPU above threshold',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'number', id: 'threshold', label: 'CPU % over', default: 85, min: 0, max: 100 }],
		callback: (f) => state.cpu > Number(f.options.threshold),
	}
	fb.reboot_needed = {
		type: 'boolean',
		name: 'System: LinkPi needs a reboot',
		description: 'True when the LinkPi drops login sessions, or its memory is at or over the limit. Once full it took logins but answered nothing until rebooted.',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'number', id: 'threshold', label: 'Memory at or over (%)', default: 75, min: 50, max: 100 }],
		callback: (f) => state.sessionRefused || state.mem >= Number(f.options.threshold),
	}
	// For the System button: LINKPI / HANG while it drops sessions, LINKPI / MEM n%
	// once memory is at the limit. Nothing otherwise, so the button's own text shows.
	fb.linkpi_health = {
		type: 'advanced',
		name: 'System: LinkPi hang / memory warning (text and color)',
		description: 'LINKPI / DOWN while the LinkPi does not answer. LINKPI / HANG while it takes logins but answers nothing, LINKPI / MEM n% once its memory is at or over the limit: either way it wants a reboot.',
		affectedProperties: ['text', 'bgcolor', 'color'],
		options: [{ type: 'number', id: 'threshold', label: 'Memory at or over (%)', default: 75, min: 50, max: 100 }],
		callback: (f) => {
			if (state.sessionRefused) return { text: 'LINKPI\nHANG', bgcolor: ORANGE, color: WHITE }
			if (!state.reachable) return { text: 'LINKPI\nDOWN', bgcolor: ORANGE, color: WHITE }
			if (state.mem >= Number(f.options.threshold)) return { text: `LINKPI\nMEM ${state.mem}%`, bgcolor: ORANGE, color: WHITE }
			return {}
		},
	}
	fb.mem_high = {
		type: 'boolean',
		name: 'System: Memory above threshold',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'number', id: 'threshold', label: 'Memory % over', default: 85, min: 0, max: 100 }],
		callback: (f) => state.mem > Number(f.options.threshold),
	}
	fb.temp_high = {
		type: 'boolean',
		name: 'System: Temperature above threshold',
		defaultStyle: { bgcolor: ORANGE, color: WHITE },
		options: [{ type: 'number', id: 'threshold', label: 'Temperature over (C)', default: 75, min: 0, max: 120 }],
		callback: (f) => state.temp > Number(f.options.threshold),
	}

	// ---- Mix ----
	if (self.enableMix) {
		fb.layout_active = {
			type: 'boolean',
			name: 'Mix: Layout active',
			defaultStyle: { bgcolor: GREEN, color: WHITE },
			options: [{ type: 'dropdown', id: 'layout', label: 'Layout', choices: layoutChoices(state), default: state.layouts[0]?.id ?? 0 }],
			callback: (f) => state.curLayId === Number(f.options.layout),
		}
		fb.layout_tile = {
			type: 'advanced',
			name: 'Mix: Layout picture (slots, red with source names while on air)',
			description: "The layout drawn from the encoder's own slot geometry. The layout in use has its filled slots red, each with the name of the source in it.",
			affectedProperties: ['png64'],
			options: [{ type: 'dropdown', id: 'layout', label: 'Layout', choices: layoutChoices(state), default: state.layouts[0]?.id ?? 0 }],
			callback: (f) => {
				const id = Number(f.options.layout)
				const slots = state.layoutShapes[id]
				if (!slots) return {}
				const live = state.curLayId === id
				// A switched-off input draws nothing, so its slot shows empty.
				const seen = new Set(state.visibleSources())
				const labels = live ? slots.map((s, i) => (seen.has(String(state.srcV[i])) ? state.shortSourceName(state.srcV[i]) : '')) : []
				return { png64: drawLayout(slots, { live, labels }) }
			},
		}
		fb.prepared_layout_tile = {
			type: 'advanced',
			name: 'Mix: Prepared layout (its picture; red while on air)',
			description: 'The layout last arranged on the encoder, drawn with the source in each slot. Red while it is the picture that is sent.',
			affectedProperties: ['png64', 'text'],
			options: [],
			callback: () => {
				const p = self.prepared.get()
				if (!p) return { text: 'NO LAYOUT' }
				const slots = state.layoutShapes[p.layId]
				const live = state.curLayId === p.layId
				// Names come from what is on air while live, otherwise from what was prepared.
				const list = live ? state.srcV : p.srcV
				const labels = (slots || []).map((s, i) => {
					const id = list[i]
					if (id == null || String(id) === '-1') return ''
					return state.channelById(id)?.enable === false ? '' : state.shortSourceName(id)
				})
				const out = { text: self.prepared.name(p) }
				if (slots) out.png64 = drawLayout(slots, { live, labels })
				return out
			},
		}
		fb.cut_tile = {
			type: 'advanced',
			name: 'Mix: Cut button (red on screen / green signal / grey none)',
			description:
				'Red: the source is in the picture that is sent. Green: it has a signal, ready to cut to. Black with grey text: no signal. A network input counts as having a signal while its picture changes or its sound moves.',
			affectedProperties: ['bgcolor', 'color'],
			options: [{ type: 'dropdown', id: 'source', label: 'Source', choices: state.videoSources(), default: state.videoSources()[0]?.id ?? '0' }],
			callback: (f) => {
				const id = String(f.options.source)
				if (state.visibleSources().includes(id)) return { bgcolor: RED, color: WHITE }
				if (state.hasSignal(id)) return { bgcolor: GREEN, color: WHITE }
				return { bgcolor: BLACK, color: GREY }
			},
		}
		fb.source_on_air = {
			type: 'boolean',
			name: 'Mix: Source on screen (tally)',
			description: 'True while the source is in any slot of the layout in use, so seen in the picture that is sent.',
			defaultStyle: { bgcolor: RED, color: WHITE },
			options: [{ type: 'dropdown', id: 'source', label: 'Source', choices: state.videoSources(), default: state.videoSources()[0]?.id ?? '0' }],
			callback: (f) => state.visibleSources().includes(String(f.options.source)),
		}
		fb.slot_source = {
			type: 'boolean',
			name: 'Mix: Slot source is',
			defaultStyle: { bgcolor: GREEN, color: WHITE },
			options: [
				{ type: 'dropdown', id: 'slot', label: 'Slot', choices: slotChoices(state), default: 0 },
				{ type: 'dropdown', id: 'source', label: 'Source', choices: [{ id: '-1', label: 'none' }, ...state.videoSources()], default: '-1' },
			],
			callback: (f) => String(state.srcV[Number(f.options.slot)]) === String(f.options.source),
		}
		fb.audio_tile = {
			type: 'advanced',
			name: 'Mix: Audio button (ON / OFF / AFV label and color)',
			description: 'Red while the source is in the mix (on air), green for AFV waiting for its picture, black when off.',
			affectedProperties: ['text', 'color', 'bgcolor'],
			options: [{ type: 'dropdown', id: 'source', label: 'Source', choices: state.audioSources(), default: state.audioSources()[0].id }],
			callback: (f) => {
				const id = String(f.options.source)
				const src = state.audioSources().find((s) => s.id === id)
				const name = src ? src.label : id
				const inMix = state.srcA.includes(id)
				const m = self.audio.mode(id)
				if (m === 'afv') return { bgcolor: inMix ? RED : GREEN, color: WHITE, text: `${name}\\nAFV` }
				const label = m ? m.toUpperCase() : inMix ? 'ON' : 'OFF'
				return { bgcolor: inMix ? RED : BLACK, color: WHITE, text: `${name}\\n${label}` }
			},
		}
		fb.audio_meter = {
			type: 'advanced',
			name: 'Mix: Audio level meter',
			description:
				'Per side: L/R, an alive lamp (sound present), the level bar and a clip lamp (held 2 s). In color when the source is in the mix that is sent, grey when it is not. MIX OUT is the sent sound itself.',
			affectedProperties: ['png64'],
			options: [
				{
					type: 'dropdown',
					id: 'source',
					label: 'Source',
					choices: state.meterSources(),
					default: state.meterSources()[0]?.id ?? 'mix',
					disableAutoExpression: true,
				},
			],
			// Companion no longer calls subscribe; a button announces itself the first
			// time it is drawn, and unsubscribe still says when it is gone.
			unsubscribe: (f) => self.meter.unsubscribe(f.id),
			callback: (f) => {
				self.meter.subscribe(f.id)
				const src = String(f.options.source)
				const isMix = src === 'mix'
				const chId = isMix ? state.mixId : Number(src)
				const inMix = isMix ? state.srcA.length > 0 : state.srcA.includes(src)
				// The mix has no mode of its own; a source shows what a press set it to.
				const mode = isMix ? null : self.audio.mode(src) || (inMix ? 'on' : 'off')
				const reading = isMix ? state.mixEnabled !== false : state.hasSignal(src)
				return { png64: drawMeter({ sides: self.meter.sides(chId), inMix, reading, mode }) }
			},
		}
		fb.audio_in_mix = {
			type: 'boolean',
			name: 'Mix: Audio in mix',
			defaultStyle: { bgcolor: RED, color: WHITE },
			options: [{ type: 'dropdown', id: 'source', label: 'Source', choices: state.audioSources(), default: state.audioSources()[0].id }],
			callback: (f) => state.srcA.includes(String(f.options.source)),
		}
		fb.no_audio_in_mix = {
			type: 'boolean',
			name: 'Mix: No audio in mix',
			defaultStyle: { bgcolor: ORANGE, color: WHITE },
			options: [],
			callback: () => state.srcA.length === 0,
		}
	}

	return fb
}

module.exports = { getFeedbacks }
