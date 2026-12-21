// Action definitions. Every write is read-modify-write: read the current config,
// change only the asked field, write the whole back, so untouched fields and the
// push URLs survive. After a write the poll is poked so the buttons catch up.
const { P, SINGLE_LAYOUT_NAMES } = require('./api.js')
const { TARGET_SLOTS } = require('./config.js')

const MODE = [
	{ id: 'on', label: 'On' },
	{ id: 'off', label: 'Off' },
	{ id: 'toggle', label: 'Toggle' },
]

// Every form slot is offered even before the LinkPi is read, so a saved button's
// target is never "not in the list" while the module starts.
function platformChoices(self) {
	const n = Math.max(self.state.platforms.length, TARGET_SLOTS)
	return Array.from({ length: n }, (_, i) => ({ id: i, label: self.targetLabel(i) }))
}
function layoutChoices(state) {
	return state.layouts.map((l) => ({ id: l.id, label: l.name }))
}
function slotChoices(state) {
	const n = Math.max(state.counts.slots, 1)
	return Array.from({ length: n }, (_, i) => ({ id: i, label: `Slot ${i + 1}` }))
}

function applyMode(current, mode) {
	if (mode === 'on') return true
	if (mode === 'off') return false
	return !current
}

const AUDIO_MODE_CHOICES = [
	{ id: 'cycle', label: 'Cycle OFF → ON → AFV' },
	{ id: 'on', label: 'ON (always in the mix)' },
	{ id: 'off', label: 'OFF' },
	{ id: 'afv', label: 'AFV (audio follows video)' },
	{ id: 'manual', label: 'Leave to the encoder' },
]

/** Run a writing action: do the write, then poke the poll so buttons catch up. */
// Writes run one at a time. Most of them read a whole settings file from the encoder,
// change one thing and write it all back; two at once (a button with two actions,
// or two quick presses) would each write back the other's old values. A button
// with Auto-push OFF and STOP ALL did exactly that: the stop turned a target off,
// then the auto-push write put it back on.
async function write(self, fn) {
	await self.serial(fn)
	self.pokePoll()
}

/**
 * Put targets on air or take them off. On: enable each target that is in use
 * (a target switched out of use in the form is never enabled — it is turned off)
 * and start the encoder's push if it is not running; targets added to a running push
 * join without disturbing the others. Off: disable them, and end the push once no
 * target is left on.
 */
async function setOnAir(self, list, on) {
	const conf = await self.lph.get(P.pushConf)
	if (!conf || !Array.isArray(conf.url)) return
	let changed = false
	// Starting from nothing on air: only what was pressed goes. A target left
	// enabled on the encoder (after a reboot, say) would otherwise ride along with the
	// encoder's global start.
	if (on) {
		const ps = await self.lph.get(P.pushState).catch(() => null)
		if (ps && !ps.pushing) {
			conf.url.forEach((t, i) => {
				if (t && t.enable && !list.includes(i)) {
					t.enable = false
					changed = true
				}
			})
		}
	}
	for (const i of list) {
		const t = conf.url[i]
		if (!t) continue
		const want = on && self.targetInUse(i)
		if (!!t.enable !== want) {
			t.enable = want
			changed = true
		}
	}
	// The encoder's start is global, so before any push make sure nothing out of use
	// is enabled — even one turned on from the encoder's own page goes off here.
	conf.url.forEach((t, i) => {
		if (t && t.enable && !self.targetInUse(i)) {
			t.enable = false
			changed = true
		}
	})
	if (changed) await self.lph.post(P.setPush, conf)
	const anyOn = conf.url.some((u) => u.enable)
	if (anyOn && on) await self.lph.get(P.start)
	if (!anyOn) await self.lph.get(P.stop)
}

/** Read the mix fresh and write the audio list the per-source modes call for. */
async function applyAudioNow(self) {
	const cur = await self.lph.get(P.layout)
	const srcA = Array.isArray(cur.srcA) ? cur.srcA.map(String) : []
	const srcV = Array.isArray(cur.srcV) ? cur.srcV.map(String) : []
	const want = self.audio.desired(srcA, self.audio.programOf(srcV))
	await self.lph.post(P.setLayout, { layId: Number(cur.curLayId), srcA: want })
}

function getActions(self) {
	const state = self.state
	const actions = {}

	// ---- Push ----
	// Every push action goes through setOnAir: a target is on air when the encoder has
	// it enabled while the push runs, and the module starts the encoder's (global)
	// push with the first target on and ends it with the last one off. A target
	// out of use in the form is locked off — no action here can send it.
	const allTargets = () => state.platforms.map((p, i) => i)
	const onAir = (i) => state.pushing && !!(state.platforms[i] || {}).enable

	actions.push_start = {
		name: 'Push: PUSH ALL (every target in use)',
		options: [],
		callback: () => write(self, () => setOnAir(self, allTargets(), true)),
	}
	actions.push_stop = {
		name: 'Push: STOP ALL',
		options: [],
		callback: () => write(self, () => setOnAir(self, allTargets(), false)),
	}
	actions.push_toggle = {
		name: 'Push: PUSH ALL / STOP ALL (toggle)',
		options: [],
		callback: () => write(self, () => setOnAir(self, allTargets(), !state.pushing)),
	}
	actions.push_platform = {
		name: 'Push: Target on air / off',
		options: [
			{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 },
			{ type: 'dropdown', id: 'mode', label: 'Mode', choices: MODE, default: 'toggle' },
		],
		callback: (e) => {
			const i = Number(e.options.platform)
			return write(self, () => setOnAir(self, [i], applyMode(onAir(i), e.options.mode)))
		},
	}
	actions.push_autopush = {
		name: 'Push: Auto-push on boot',
		options: [{ type: 'dropdown', id: 'mode', label: 'Mode', choices: MODE, default: 'toggle' }],
		callback: (e) =>
			write(self, async () => {
				const conf = await self.lph.get(P.pushConf)
				conf.autorun = applyMode(!!conf.autorun, e.options.mode)
				await self.lph.post(P.setPush, conf)
			}),
	}
	actions.push_target = {
		name: 'Push: PUSH / STOP this target',
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (e) => {
			const i = Number(e.options.platform)
			return write(self, () => setOnAir(self, [i], !onAir(i)))
		},
	}
	actions.push_start_only = {
		name: 'Push: Put this target on air',
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (e) => write(self, () => setOnAir(self, [Number(e.options.platform)], true)),
	}
	actions.push_master = {
		name: 'Push: PUSH ALL / STOP ALL (choose)',
		options: [{ type: 'dropdown', id: 'mode', label: 'Mode', choices: MODE, default: 'toggle' }],
		callback: (e) => write(self, () => setOnAir(self, allTargets(), applyMode(state.pushing, e.options.mode))),
	}

	// ---- HDMI output: which picture a video output shows ----
	actions.output_source = {
		name: 'HDMI Output: Send source to output',
		description: 'Routes a source (an input, a network input or the Mix) to a video output of the LinkPi, and switches the output on. The output carries that source\'s sound too.',
		options: [
			{ type: 'dropdown', id: 'output', label: 'Output', choices: state.outputChoices(), default: state.outputChoices()[0]?.id ?? 'output' },
			{ type: 'dropdown', id: 'source', label: 'Source', choices: state.outputSources(), default: state.outputSources()[0]?.id ?? '0' },
		],
		callback: (e) =>
			write(self, async () => {
				const key = String(e.options.output)
				const cur = (await self.lph.get(P.output)) || {}
				const { type, ...was } = cur[key] || {}
				await self.lph.post(P.setOutput, { [key]: { ...was, enable: true, src: Number(e.options.source) } })
			}),
	}

	// ---- Mix ----
	if (self.enableMix) {
		actions.mix_layout = {
			name: 'Mix: Recall layout',
			options: [{ type: 'dropdown', id: 'layout', label: 'Layout', choices: layoutChoices(state), default: state.layouts[0]?.id ?? 0 }],
			callback: (e) => write(self, () => self.lph.post(P.setLayout, { layId: Number(e.options.layout) })),
		}
		actions.mix_layout_prepared = {
			name: 'Mix: Recall the layout prepared on the encoder',
			description:
				'Brings back the multi-picture layout last arranged on the encoder, with the same source in each slot. Layouts and slots are set on the encoder; this never picks a layout nobody arranged.',
			options: [],
			callback: () =>
				write(self, async () => {
					const p = self.prepared.get()
					if (!p) {
						self.log('warn', 'No layout prepared yet: arrange a multi-picture layout on the encoder first')
						return
					}
					const srcV = [...p.srcV, ...state.srcV.slice(p.srcV.length)]
					const body = { layId: p.layId, srcV }
					// Audio-follow-video goes with slot 1, in the same write.
					if (self.audio.anyManaged()) body.srcA = self.audio.desired(state.srcA, srcV[0])
					await self.lph.post(P.setLayout, body)
				}),
		}
		actions.mix_slot = {
			name: 'Mix: Set slot source',
			options: [
				{ type: 'dropdown', id: 'slot', label: 'Slot', choices: slotChoices(state), default: 0 },
				{ type: 'dropdown', id: 'source', label: 'Source', choices: [{ id: '-1', label: 'none' }, ...state.videoSources()], default: '-1' },
			],
			callback: (e) =>
				write(self, async () => {
					const cur = await self.lph.get(P.layout)
					const srcV = Array.isArray(cur.srcV) ? cur.srcV.map(String) : []
					const i = Number(e.options.slot)
					while (srcV.length <= i) srcV.push('-1')
					srcV[i] = String(e.options.source)
					const body = { layId: Number(cur.curLayId), srcV }
					// Slot 1 is the program picture: let audio-follow-video move with it.
					if (i === 0 && self.audio.anyManaged()) {
						const srcA = Array.isArray(cur.srcA) ? cur.srcA.map(String) : []
						body.srcA = self.audio.desired(srcA, srcV[0])
					}
					await self.lph.post(P.setLayout, body)
				}),
		}
		actions.audio_mode = {
			name: 'Mix: Audio mode (ON / OFF / AFV)',
			description: 'AFV puts a source in the mix only while its picture is on program (slot 1 of the mix).',
			options: [
				{ type: 'dropdown', id: 'source', label: 'Source', choices: state.audioSources(), default: state.audioSources()[0].id },
				{ type: 'dropdown', id: 'mode', label: 'Mode', choices: AUDIO_MODE_CHOICES, default: 'cycle' },
			],
			callback: (e) =>
				write(self, async () => {
					const id = String(e.options.source)
					let m = e.options.mode
					if (m === 'cycle') m = self.audio.nextMode(id)
					if (m === 'afv' && !self.audio.canFollow(id)) m = 'on'
					self.audio.setMode(id, m === 'manual' ? null : m)
					await applyAudioNow(self)
				}),
		}
		actions.mix_audio = {
			name: 'Mix: Audio in mix (on / off)',
			options: [
				{ type: 'dropdown', id: 'source', label: 'Source', choices: state.audioSources(), default: state.audioSources()[0].id },
				{ type: 'dropdown', id: 'mode', label: 'Mode', choices: MODE, default: 'toggle' },
			],
			callback: (e) =>
				write(self, async () => {
					// Same as setting the source's mode to ON or OFF, so it stays put
					// alongside AFV sources.
					const id = String(e.options.source)
					const on = applyMode(state.srcA.includes(id), e.options.mode)
					self.audio.setMode(id, on ? 'on' : 'off')
					await applyAudioNow(self)
				}),
		}
		actions.mix_cut = {
			name: 'Mix: Cut to source',
			options: [{ type: 'dropdown', id: 'source', label: 'Source', choices: state.videoSources(), default: state.videoSources()[0]?.id ?? '0' }],
			callback: (e) =>
				write(self, async () => {
					const single = state.layouts.find((l) => SINGLE_LAYOUT_NAMES.includes(l.name) || /single|单/i.test(l.name))
					const layId = single ? Number(single.id) : Number(state.curLayId)
					// Only slot 1 changes. The other slots are what was arranged on the
					// encoder, kept so a layout recalled later still has them.
					const cur = await self.lph.get(P.layout)
					const srcV = Array.isArray(cur.srcV) ? cur.srcV.map(String) : []
					srcV[0] = String(e.options.source)
					const body = { layId, srcV }
					// Audio-follow-video in the same write, so sound and picture cut together.
					if (self.audio.anyManaged()) body.srcA = self.audio.desired(state.srcA, srcV[0])
					await self.lph.post(P.setLayout, body)
				}),
		}
	}

	// ---- Record ----
	actions.record_start = {
		name: 'Record: Start',
		options: [],
		callback: () => write(self, () => self.lph.get(P.startRec)),
	}
	actions.record_stop = {
		name: 'Record: Stop',
		options: [],
		callback: () => write(self, () => self.lph.get(P.stopRec)),
	}

	return actions
}

module.exports = { getActions }
