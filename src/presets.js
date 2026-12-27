// Presets: ready buttons wiring an action to its feedback and a label, grouped by
// function. setPresetDefinitions takes two arguments here: the sections and the
// definitions they name. Variable references use the connection's own label.
// Colours follow colors.js; the push buttons get theirs from the two advanced
// feedbacks, which also blink them.
const { WHITE, BLACK, ORANGE, YELLOW } = require('./colors.js')
const { TARGET_SLOTS } = require('./config.js')
const { twoLines } = require('./util.js')

// One fixed text size on every button, so the labels do not jump in size as the
// text changes length (as 'auto' does).
function baseStyle(text) {
	return { text: text ?? '', size: '14', color: WHITE, bgcolor: BLACK, show_topbar: false }
}
function step(actionId, options) {
	return [{ down: [{ actionId, options: options || {} }], up: [] }]
}
// Held for LONG_MS before it fires, so a brush against the key never starts or
// ends a broadcast. A shorter press does nothing (the short-press group is empty).
const LONG_MS = 500
// PUSH ALL / STOP ALL reaches every broadcast at once, so it takes longer.
const LONG_ALL_MS = 1000
function longStep(actionId, options, ms = LONG_MS) {
	return [{ down: [], up: [], [ms]: { options: { runWhileHeld: true }, actions: [{ actionId, options: options || {} }] } }]
}

function getPresets(self) {
	const V = (name) => `$(${self.label}:${name})`
	const state = self.state
	const presets = {}
	const structure = []
	const section = (id, name, ids) => structure.push({ id, name, definitions: ids })

	// Preset ids are kept from earlier versions on purpose: Companion updates a
	// button placed as "Linked" whenever its preset changes, so a stable id carries
	// buttons already on a page over to the new design.

	// ---- Push: PUSH ALL / STOP ALL and one PUSH / STOP per target ----
	// "In use" is the switch in the connection settings: a target switched off
	// there is never sent, by these or any other button. A target's button comes twice:
	// a plain press, and a long-press one (held 0.5 s) for the show itself. The one for
	// ALL comes only as a long press (1 s): a brush against it would end every broadcast.
	// The long-press ones keep the older ids (push_start, platform_N), so buttons
	// already placed as Linked become the safe kind.
	const nTargets = Math.min(state.counts.platforms, TARGET_SLOTS)
	const pushSet = (long) => {
		const s = long ? longStep : step
		const tag = long ? ' (hold 0.5 s)' : ''
		const ids = []
		if (long) {
			presets.push_start = {
				type: 'simple',
				name: 'PUSH ALL / STOP ALL (hold 1 s)',
				style: baseStyle('PUSH\\nALL'),
				steps: longStep('push_toggle', {}, LONG_ALL_MS),
				feedbacks: [{ feedbackId: 'push_all_tile', options: {} }],
			}
			ids.push('push_start')
		}
		for (let i = 0; i < nTargets; i++) {
			const id = long ? `platform_${i + 1}` : `target_${i + 1}_tap`
			presets[id] = {
				type: 'simple',
				name: `${self.targetLabel(i)}: PUSH / STOP${tag}`,
				style: baseStyle(`PUSH\\n${V(`target_${i + 1}_name`)}`),
				steps: s('push_target', { platform: i }),
				feedbacks: [{ feedbackId: 'target_tile', options: { platform: i } }],
			}
			ids.push(id)
		}
		return ids
	}
	// Sections are named by where the picture goes, so RTMP and HDMI buttons are
	// told apart at a glance.
	const tapIds = pushSet(false)
	if (tapIds.length) section('push', 'RTMP Output (push)', tapIds)
	section('push_long', 'RTMP Output (push, Long Press)', pushSet(true))

	// ---- HDMI Output: one button per source for each video output ----
	// A VGA port is left out (not brought out on most models); its action is there.
	const outs = state.outputsKnown ? state.outputs.filter((o) => o.type !== 'vga') : [{ key: 'output', label: 'HDMI Out' }]
	const outIds = []
	for (const o of outs) {
		const head = o.label.replace(/ Out/, '')
		for (const src of state.outputSources()) {
			const id = `out_${o.key}_${src.id}`
			presets[id] = {
				type: 'simple',
				name: `${o.label} ← ${src.label}`,
				style: baseStyle(`${head} OUT\n${src.label}`),
				steps: step('output_source', { output: o.key, source: src.id }),
				feedbacks: [{ feedbackId: 'output_source', options: { output: o.key, source: src.id }, style: { bgcolor: YELLOW, color: BLACK } }],
			}
			outIds.push(id)
		}
	}
	if (outIds.length) section('hdmi_out', 'HDMI Output', outIds)

	// ---- Status ----
	presets.input_tile = {
		type: 'simple',
		name: 'Watched input',
		style: baseStyle(V('watched_input_resolution')),
		steps: [],
		feedbacks: [{ feedbackId: 'input_signal', options: { input: self.config.watchedInput || 0 }, style: { bgcolor: ORANGE, color: WHITE } }],
	}
	// Shows only; pressing does nothing. Kept under the old toggle's id, so a button
	// placed from it becomes this.
	presets.push_toggle = {
		type: 'simple',
		name: 'On-air state and clock (IDLE / CONN / LIVE)',
		style: baseStyle(`${V('push_state')}\\n${V('elapsed')}`),
		steps: [],
		feedbacks: [{ feedbackId: 'push_state_style', options: {} }],
	}
	presets.system_tile = {
		type: 'simple',
		name: 'System (CPU / memory / temp)',
		style: baseStyle(`CPU ${V('cpu')}%\\nMEM ${V('mem')}%\\n${V('temp')}°C`),
		steps: [],
		feedbacks: [
			{ feedbackId: 'temp_high', options: { threshold: 75 }, style: { bgcolor: ORANGE, color: WHITE } },
			{ feedbackId: 'cpu_high', options: { threshold: 85 }, style: { bgcolor: ORANGE, color: WHITE } },
			{ feedbackId: 'mem_high', options: { threshold: 85 }, style: { bgcolor: ORANGE, color: WHITE } },
			// Last, so it wins: LINKPI / HANG or LINKPI / MEM n%, a reboot is due.
			{ feedbackId: 'linkpi_health', options: { threshold: 75 } },
		],
	}
	const statusIds = ['push_toggle', 'input_tile', 'system_tile']
	for (const ch of state.channels) {
		const id = `${ch.slug}_tile`
		presets[id] = {
			type: 'simple',
			name: `${ch.name} tile`,
			style: baseStyle(`${V(`${ch.slug}_name`)}\\n${V(`${ch.slug}_status`)}`),
			steps: [],
			feedbacks: [{ feedbackId: 'input_signal', options: { input: ch.id }, style: { bgcolor: ORANGE, color: WHITE } }],
		}
		statusIds.push(id)
	}
	section('status', 'Status', statusIds)

	if (self.enableMix) {
		// ---- Layout: the one layout prepared on the encoder, and nothing else ----
		// Layouts and the source in each slot are arranged on the encoder. A button per
		// layout could bring up one nobody arranged — a wrong picture on air — so
		// there is only this: bring back what was prepared there.
		presets.layout_prepared = {
			type: 'simple',
			name: 'Layout: recall the one prepared on the encoder',
			style: { ...baseStyle('LAYOUT'), alignment: 'center:bottom' },
			steps: step('mix_layout_prepared'),
			feedbacks: [{ feedbackId: 'prepared_layout_tile', options: {} }],
		}
		section('layout', 'Layout (prepared on the encoder)', ['layout_prepared'])

		// ---- Switcher cut: one button per input the encoder actually has ----
		const cutIds = []
		for (const s of state.videoSources()) {
			const id = `cut_${s.id}`
			// Tally: red on screen, green with a signal (ready), black/grey without. Under the
			// name, NO SIGNAL or OFF while there is something to say. A press cuts all the same.
			const slug = state.channelById(s.id)?.slug
			const alert = slug && V(`${slug}_alert`)
			// Matched word by word: before the LinkPi is read the variable has no value, and
			// only the name must show.
			const known = ['OFF', 'NO SIGNAL', 'NO SIGNAL?'].map((w) => `${alert} == '${w}'`).join(' || ')
			presets[id] = {
				type: 'simple',
				name: `Cut to ${s.label}`,
				style: alert ? { ...baseStyle(`(${known}) ? concat(${JSON.stringify(twoLines(s.label))}, '\\n', ${alert}) : ${JSON.stringify(s.label)}`), textExpression: true } : baseStyle(s.label),
				steps: step('mix_cut', { source: s.id }),
				feedbacks: [{ feedbackId: 'cut_tile', options: { source: s.id } }],
			}
			cutIds.push(id)
		}
		section('switcher', 'Switcher (cut to source)', cutIds)

		// ---- Audio Level Meter: L/R bars, in colour while in the mix, grey when not ----
		// One button per source does both jobs: it shows the level and the mix mode,
		// and a press cycles the mode OFF -> ON -> AFV. (The text-only Audio Mix
		// buttons it replaced are gone; the audio_mode action is still there for
		// buttons of your own.) A colour key or a still image has no sound.
		const meterIds = []
		for (const s of state.meterSources()) {
			const id = `meter_${s.id}`
			presets[id] = {
				type: 'simple',
				name: s.id === 'mix' ? 'Level: MIX OUT (the sound that is sent)' : `Level: ${s.label} (press: OFF / ON / AFV)`,
				style: { ...baseStyle(s.label), alignment: 'center:top' },
				// A press cycles the source OFF -> ON -> AFV; the mix itself only shows.
				steps: s.id === 'mix' ? [] : step('audio_mode', { source: s.id, mode: 'cycle' }),
				feedbacks: [{ feedbackId: 'audio_meter', options: { source: s.id } }],
			}
			meterIds.push(id)
		}
		presets.no_audio = {
			type: 'simple',
			name: 'No-audio warning',
			style: baseStyle('NO\\nAUDIO'),
			steps: [],
			feedbacks: [{ feedbackId: 'no_audio_in_mix', options: {}, style: { bgcolor: ORANGE, color: WHITE } }],
		}
		meterIds.push('no_audio')
		section('audio_meter', 'Audio Level Meter', meterIds)
	}

	return [structure, presets]
}

module.exports = { getPresets }
