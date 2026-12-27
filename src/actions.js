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

/** true / false for ON / OFF, null for a toggle (decided from a fresh read). */
function fixedMode(mode) {
	return mode === 'on' ? true : mode === 'off' ? false : null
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
const MAX_WAIT_MS = 10000

async function write(self, fn, { stop = false, queue = 'mix', asked = Date.now() } = {}) {
	// A press that had to wait too long is dropped, but never one that stops a push, or
	// may turn out to (a toggle): that one can ask whether it is late, and then only stops.
	try {
		await self.serial(() => fn(() => Date.now() - asked > MAX_WAIT_MS), stop ? { queue } : { queue, maxWaitMs: MAX_WAIT_MS })
	} finally {
		// Also after a failure: the LinkPi may have done it and only its answer was lost.
		self.pokePoll()
	}
}

/**
 * Put targets on air or take them off. On: enable each target that is in use
 * (a target switched out of use in the form is never enabled — it is turned off)
 * and start the encoder's push if it is not running; targets added to a running push
 * join without disturbing the others. Off: disable them, and end the push once no
 * target is left on.
 */
const ALL = 'all'

// How long after a stop a second tap on the same button still means stop. People tap
// STOP twice; the second one must not put the push back on air.
const STOP_AGAIN_MS = 1500
/** Run a stop of target `i` (or ALL), remembering it for the taps that follow. */
async function stopping(self, i, run) {
	const recent = (self.recentStops = self.recentStops || {})
	recent[i] = Infinity
	try {
		return await run()
	} finally {
		recent[i] = Date.now() + STOP_AGAIN_MS
	}
}

const justStopped = (self, i) => (self.recentStops?.[i] || 0) > Date.now()
// Its broadcast just ended by itself or from the web page: a press now was aimed at STOP.
const justEnded = (self, i) => Date.now() - (self.state.endedAt?.[i] || 0) < STOP_AGAIN_MS

/** Run a start of target `i` (or ALL), remembering that it is under way. */
async function starting(self, i) {
	const now = (self.startsUnderWay = self.startsUnderWay || {})
	now[i] = (now[i] || 0) + 1
	const stopped = stopWatch(self)
	const asked = Date.now()
	// Pressed for the LinkPi at this address: never carried over to another one.
	const address = self.addressId
	const moved = () => self.addressId !== address
	try {
		// A Cut pressed before it (on the same button, say) comes first, so the broadcast
		// opens on that picture. Waited for out here: a STOP meanwhile is not held up.
		await self.chains?.mix
		// A stop just now left targets switched on in the list, and the LinkPi still says that
		// it is pushing: from before the stop, or started again elsewhere? Its next answers
		// tell, so this start waits for them (5 s at most) rather than guess who is on air.
		let waited = false
		while (self.state.leftBehind() && !moved() && !stopped(i) && !self.destroyed) {
			waited = true
			await new Promise((r) => setTimeout(r, 50))
		}
		return await write(
			self,
			(late) => {
				if (moved()) throw new Error('not started: the LinkPi address was changed meanwhile')
				return setOnAir(self, i === ALL ? ALL : [i], true, late, (j) => moved() || stopped(j), waited)
			},
			{ queue: 'push', asked },
		)
	} finally {
		now[i] -= 1
	}
}

/** A stop was asked for: a start still waiting or under way for the same target gives up. */
function markStop(self, i) {
	const marks = (self.stopMarks = self.stopMarks || {})
	marks[i] = (marks[i] || 0) + 1
}

/** For a start asked for now: has target `j` been stopped since, by itself or by STOP ALL? */
function stopWatch(self) {
	const then = { ...self.stopMarks }
	const moved = (k) => (self.stopMarks?.[k] || 0) !== (then[k] || 0)
	return (j) => moved(ALL) || moved(j)
}

const underWay = (self, i) => (self.startsUnderWay?.[i] || 0) > 0

/**
 * Take target `i` off air. `again`: the button no longer shows STOP, but this is a tap
 * straight after one. It stops as well, but does not make the wait any longer, or
 * someone tapping PUSH to go back on air would never get there.
 */
function stopTarget(self, i, again = false) {
	markStop(self, i)
	const othersStart = Object.keys(self.startsUnderWay || {}).some((k) => k !== String(i) && underWay(self, k))
	if (self.pendingPush > 0 && !othersStart) self.stopOut = Promise.all([self.stopOut, endIfAlone(self, i)])
	const run = () => write(self, () => setOnAir(self, [i], false), { stop: true, queue: 'push' })
	return again ? run() : stopping(self, i, run)
}

/**
 * A STOP behind another push write that hangs: when the LinkPi's own list, read now, has
 * no other target on, end the push at once. The STOP in its turn does the rest. A start
 * asked for later waits for this (stopOut).
 */
async function endIfAlone(self, i) {
	self.lph.urgent?.()
	try {
		const conf = await self.lph.get(P.pushConf)
		if (!Array.isArray(conf?.url) || !conf.url[i]?.enable || conf.url.some((t, j) => t && t.enable && j !== i)) return
		await self.lph.get(P.stop)
		self.state.stopTaken()
		self.showPush?.()
	} catch {
		// The STOP in its turn asks again.
	}
}

/** A toggle that would start, while it is not known what is on air: its button is grey. */
function pushKnown(self) {
	if (self.state.pushKnown()) return true
	self.log('warn', 'Not started: what is on air has not been read from the LinkPi yet')
	return false
}

/**
 * A toggle press does what its button showed. STOP only ever stops: the LinkPi may have
 * rebooted since, its push gone, and a start would put it back on air. PUSH only ever
 * starts: a target already on air (put there from the web page, or before Companion
 * restarted) stays on. The one exception is a second press while the start asked for by
 * the first is still under way: it cancels it.
 */
function toggleTarget(self, i) {
	const { pushing, platforms } = self.state
	if ((pushing && platforms[i]?.enable) || underWay(self, i)) return stopTarget(self, i)
	if (justStopped(self, i) || justStopped(self, ALL) || justEnded(self, i)) return stopTarget(self, i, true)
	return pushKnown(self) ? starting(self, i) : undefined
}

/** The PUSH ALL / STOP ALL toggle, by the same rule. */
function toggleAll(self) {
	if (self.state.pushing || underWay(self, ALL)) return stopAll(self)
	// The last target just taken off showed STOP ALL here as well.
	if (Object.keys(self.recentStops || {}).some((k) => justStopped(self, k)) || justEnded(self, ALL)) return stopAll(self, true)
	return pushKnown(self) ? starting(self, ALL) : undefined
}

/** STOP ALL with other push writes still queued: stop at once, then again in turn. */
function stopAll(self, again = false) {
	markStop(self, ALL)
	if (self.pendingPush > 0) {
		self.lph.urgent?.()
		self.state.startedAt = 0
		// A later start waits for it, or it could end that push if the LinkPi is slow.
		self.stopOut = Promise.all([self.stopOut, self.lph.get(P.stop).catch(() => {})])
	}
	const run = () => write(self, () => setOnAir(self, ALL, false), { stop: true, queue: 'push' })
	return again ? run() : stopping(self, ALL, run)
}

async function setOnAir(self, list, on, late = () => false, cancelled = () => false, waited = false) {
	if (!on) self.lph.urgent?.()
	else await self.stopOut
	const isAll = list === ALL
	// One bad answer must not lose a stop: each of its steps is asked for twice, the
	// second time past a login hold the first one may have started.
	const insist = (step) =>
		step().catch((e) => {
			if (on) throw e
			self.lph.urgent?.()
			return step()
		})
	// STOP ALL ends the push before anything else: a Push list that cannot be read or
	// saved must not keep the encoder on air.
	let stopped = false
	let stopError = null
	const stopNow = async () => {
		await insist(() => self.lph.get(P.stop))
		stopped = true
		self.state.stopTaken()
		self.showPush?.()
	}
	// Refused twice, the targets are still switched off below, and the stop sent again.
	const tryStop = () => stopNow().catch((e) => (stopError = e))
	if (isAll && on === false) await tryStop()
	let conf = null
	let confError = new Error('the LinkPi gave no Push list')
	try {
		const read = () => self.lph.get(P.pushConf)
		conf = await (stopError ? read() : insist(read))
	} catch (e) {
		confError = e
	}
	const readPush = () => self.lph.get(P.pushState).catch(() => null)
	const ps = on ? (await readPush()) || (await readPush()) : null
	if (!conf || !Array.isArray(conf.url)) {
		// One target to take off, and as last read no other one is on: end the push.
		// When the list has not been readable for a while, any target in use may be on too.
		// So is one that sends data now, switched on on the LinkPi since that list was read.
		const speed = !isAll && !on ? (await readPush())?.speed : null
		const sends = (i) => Array.isArray(speed) && Number(speed[i]) > 0
		const others = self.state.platforms.some((t, i) => t && !list.includes(i) && (t.enable || sends(i) || (self.state.confLost && self.targetInUse(i))))
		if (!isAll && !stopped && on === false && self.state.platforms.length && !others && list.some((i) => self.targetInUse(i) || self.state.platforms[i]?.enable)) await stopNow()
		if (!stopped) {
			if (!isAll && !on && self.state.pushing) self.log('warn', 'This target alone could not be switched off: the LinkPi does not give its Push list. STOP ALL ends the whole push')
			throw stopError || confError
		}
		self.state.leaveOn(isAll ? ALL : list)
		self.log('warn', `Push stopped, but the targets could not be switched off: ${confError.message}`)
		return
	}
	// ALL means every target on the list just read: the cached one may be empty (just
	// started) or out of date (a target added on the encoder since the last read).
	if (isAll) list = conf.url.map((t, i) => i)
	if (on && late()) throw new Error(`dropped: waited over ${MAX_WAIT_MS / 1000} s for the LinkPi`)
	// Not knowing whether a push is running, a start could take along a target left
	// switched on on the encoder.
	if (on && !ps) throw new Error('not started: the LinkPi did not say whether it is pushing')
	const anyInUse = conf.url.some((t, i) => self.targetInUse(i))
	// Nothing set up in the form yet (a fresh connection, before SYNC TO COMPANION):
	// going on air would switch off whatever the LinkPi is sending, so do nothing.
	// Stopping is always allowed: STOP ALL stops the LinkPi's push in any case.
	if (on && !anyInUse) {
		self.log('warn', 'No target is in use in the connection settings: set them up, or use SYNC TO COMPANION first')
		return
	}
	// A greyed-out button (its target not in use) is never sent and changes nothing. One
	// that is on air all the same (taken out of use since) shows STOP, and does stop.
	if (!isAll && !list.some((i) => self.targetInUse(i) || (!on && conf.url[i]?.enable))) return
	if (on) {
		// Stopped again while this waited its turn: that stop comes next and does the rest.
		list = list.filter((i) => !cancelled(i))
		if (!list.length) return
		for (const i of list) if (!conf.url[i] && self.targetInUse(i)) self.log('warn', `Target ${i + 1} has no slot on the LinkPi yet: press SYNC TO LINKPI first`)
		// Nothing to put on air: a PUSH that starts nothing must not end what is running.
		if (!list.some((i) => conf.url[i] && self.targetInUse(i))) return
	}
	let changed = false
	// Starting from nothing on air: only what was pressed goes. A target left
	// enabled on the encoder (after a reboot, say) would otherwise ride along with the
	// encoder's global start.
	if (on) {
		// Straight after a start of our own the LinkPi may not say yet that it is pushing:
		// the target put on air a moment ago must stay on.
		if (!ps.pushing && !self.state.startSettling()) {
			conf.url.forEach((t, i) => {
				if (t && t.enable && !list.includes(i)) {
					t.enable = false
					changed = true
				}
			})
		}
	}
	// Stopped a moment ago with a list that could not be read: still switched on there. The
	// LinkPi may not have said yet that the push ended, so it must not go along now.
	const left = on ? self.state.leftBehind() : null
	// Waited for that in vain: it said "pushing" all along. What sends data was started again
	// elsewhere and stays; what sends none is still off from that stop.
	const unsure = on && waited && !left && !!self.state.leftOn && ps.pushing
	const sending = (i) => Array.isArray(ps?.speed) && Number(ps.speed[i]) > 0
	if (left || unsure) {
		conf.url.forEach((t, i) => {
			if (t && t.enable && !list.includes(i) && self.state.isLeft(i) && !(unsure && sending(i))) {
				t.enable = false
				changed = true
			}
		})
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
	// is enabled — even one turned on from the encoder's own page goes off here. A STOP
	// takes off only what was pressed.
	if (on) {
		conf.url.forEach((t, i) => {
			if (t && t.enable && !self.targetInUse(i)) {
				t.enable = false
				changed = true
			}
		})
	}
	let anyOn = conf.url.some((u) => u && u.enable)
	// Nothing left on: end the push first, so a list that fails to save cannot keep it
	// running.
	if (!anyOn && !stopped && !stopError) await tryStop()
	if (changed) {
		if (stopped) self.state.leaveOn(isAll ? ALL : list) // in case the list cannot be saved
		await insist(() => self.lph.post(P.setPush, conf))
		self.state.leftSaved(conf.url)
	}
	if (!anyOn && !stopped) await stopNow()
	// Stopped while the list was being saved: that target comes off it again, so the start
	// below (for the others, if any) does not take it along.
	for (;;) {
		const off = on ? list.filter((i) => conf.url[i]?.enable && cancelled(i)) : []
		if (!off.length) break
		for (const i of off) conf.url[i].enable = false
		await self.lph.post(P.setPush, conf)
		anyOn = conf.url.some((u) => u && u.enable)
	}
	// Already on air and nothing added: a second start would only disturb the push.
	let lost = null
	if (anyOn && on && (changed || left || !ps.pushing || (unsure && list.some((i) => conf.url[i]?.enable && !sending(i))))) {
		// No answer: it may have started all the same, so that is what is shown and gone by
		// until the LinkPi's next answers tell. A refusal is a refusal.
		await self.lph.get(P.start).catch((e) => {
			if (e?.answered) throw e
			lost = e
		})
		self.state.startedAt = self.state.sentAt = Date.now()
		self.state.leftOn = null
	}
	// Until the next read confirms it, what was just written is the state: a second
	// press straight after (to cancel, say) must see the first one.
	self.state.applyPushConf(conf)
	self.state.pushing = anyOn && (on || self.state.pushing)
	// And the buttons show it now, not at the next read.
	self.showPush?.()
	if (lost) throw lost
}

/** Read the mix fresh and write the audio list the per-source modes call for. */
async function applyAudioNow(self) {
	const cur = await self.lph.get(P.layout)
	const srcA = Array.isArray(cur.srcA) ? cur.srcA.map(String) : []
	const srcV = Array.isArray(cur.srcV) ? cur.srcV.map(String) : []
	const want = self.audio.desired(srcA, self.audio.programOf(srcV))
	await self.lph.post(P.setLayout, { layId: Number(cur.curLayId), srcA: want })
	self.state.srcA = want
}

function getActions(self) {
	const state = self.state
	const actions = {}

	// ---- Push ----
	// Every push action goes through setOnAir: a target is on air when the encoder has
	// it enabled while the push runs, and the module starts the encoder's (global)
	// push with the first target on and ends it with the last one off. A target
	// out of use in the form is locked off — no action here can send it.

	actions.push_start = {
		name: 'Push: PUSH ALL (every target in use)',
		options: [],
		callback: () => starting(self, ALL),
	}
	actions.push_stop = {
		name: 'Push: STOP ALL',
		options: [],
		callback: () => stopAll(self),
	}
	actions.push_toggle = {
		name: 'Push: PUSH ALL / STOP ALL (toggle)',
		options: [],
		callback: () => toggleAll(self),
	}
	actions.push_platform = {
		name: 'Push: Target on air / off',
		options: [
			{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 },
			{ type: 'dropdown', id: 'mode', label: 'Mode', choices: MODE, default: 'toggle' },
		],
		callback: (e) => {
			const i = Number(e.options.platform)
			const on = fixedMode(e.options.mode)
			if (on === null) return toggleTarget(self, i)
			return on ? starting(self, i) : stopTarget(self, i)
		},
	}
	actions.push_autopush = {
		name: 'Push: Auto-push on boot',
		options: [{ type: 'dropdown', id: 'mode', label: 'Mode', choices: MODE, default: 'toggle' }],
		callback: (e) =>
			write(self, async () => {
				const conf = await self.lph.get(P.pushConf)
				if (!conf || !Array.isArray(conf.url)) throw new Error('the LinkPi gave no Push list')
				conf.autorun = applyMode(!!conf.autorun, e.options.mode)
				await self.lph.post(P.setPush, conf)
			}, { queue: 'push' }),
	}
	actions.push_target = {
		name: 'Push: PUSH / STOP this target',
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (e) => toggleTarget(self, Number(e.options.platform)),
	}
	actions.push_start_only = {
		name: 'Push: Put this target on air',
		options: [{ type: 'dropdown', id: 'platform', label: 'Target', choices: platformChoices(self), default: 0 }],
		callback: (e) => starting(self, Number(e.options.platform)),
	}
	actions.push_master = {
		name: 'Push: PUSH ALL / STOP ALL (choose)',
		options: [{ type: 'dropdown', id: 'mode', label: 'Mode', choices: MODE, default: 'toggle' }],
		callback: (e) => {
			const mode = fixedMode(e.options.mode)
			if (mode === false) return stopAll(self)
			if (mode === null) return toggleAll(self)
			return starting(self, ALL)
		},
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
			callback: (e) =>
				write(self, async () => {
					const body = { layId: Number(e.options.layout) }
					// A Cut put its source in slot 1. Back to a multi-picture layout, that slot gets
					// the source it had before; the others are as they were left. The slots are
					// shared by all layouts, so this goes for any of them.
					const p = self.prepared.get()
					if (p && state.isSingleLayout(body.layId) !== true) {
						const cur = await self.lph.get(P.layout)
						if (Array.isArray(cur?.srcV) && state.isSingleLayout(cur.curLayId) === true) {
							body.srcV = cur.srcV.map(String)
							body.srcV[0] = p.srcV[0]
							if (self.audio.anyManaged()) body.srcA = self.audio.desired(Array.isArray(cur.srcA) ? cur.srcA.map(String) : state.srcA, body.srcV[0])
						}
					}
					await self.lph.post(P.setLayout, body)
				}),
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
					const cur = await self.lph.get(P.layout)
					const curV = Array.isArray(cur.srcV) ? cur.srcV.map(String) : state.srcV
					const curA = Array.isArray(cur.srcA) ? cur.srcA.map(String) : state.srcA
					const srcV = [...p.srcV, ...curV.slice(p.srcV.length)]
					const body = { layId: p.layId, srcV }
					// Audio-follow-video goes with slot 1, in the same write.
					if (self.audio.anyManaged()) body.srcA = self.audio.desired(curA, srcV[0])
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
					// Not seen in a single picture (slot 1 there is the Cut): kept for the recall.
					if (i > 0 && state.isSingleLayout(cur.curLayId) === true) self.prepared.setSlot(i, srcV[i])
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
					if (self.encoderKnown === false) return self.log('warn', 'Audio mode not changed: the LinkPi is not recognised yet, try again in a moment')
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
					if (self.encoderKnown === false) return self.log('warn', 'Audio mode not changed: the LinkPi is not recognised yet, try again in a moment')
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
					// Pressed before the layouts were read (still connecting).
					if (!state.layouts.length) {
						const list = await self.lph.get(P.deflay).catch(() => null)
						if (list) state.applyLayouts(list)
					}
					const single =
						state.layouts.find((l) => state.isSingleLayout(l.id) === true) ||
						state.layouts.find((l) => SINGLE_LAYOUT_NAMES.includes(l.name) || /single|单/i.test(l.name))
					// Only slot 1 changes. The other slots are what was arranged on the
					// encoder, kept so a layout recalled later still has them.
					const cur = await self.lph.get(P.layout)
					const layId = Number(single ? single.id : cur.curLayId)
					// Without a single-picture layout to go to, a cut would only change one
					// slot of the multi-picture layout on screen.
					if (!(layId >= 0) || (!single && state.isSingleLayout(layId) !== true)) {
						self.log('warn', 'Cut not done: no single-picture layout found on the LinkPi')
						return
					}
					const srcV = Array.isArray(cur.srcV) ? cur.srcV.map(String) : []
					srcV[0] = String(e.options.source)
					const body = { layId, srcV }
					// Audio-follow-video in the same write, so sound and picture cut together.
					const curA = Array.isArray(cur.srcA) ? cur.srcA.map(String) : state.srcA
					if (self.audio.anyManaged()) body.srcA = self.audio.desired(curA, srcV[0])
					await self.lph.post(P.setLayout, body)
				}),
		}
	}

	// ---- Record ----
	actions.record_start = {
		name: 'Record: Start',
		options: [],
		callback: () => write(self, () => self.lph.get(P.startRec), { queue: 'rec' }),
	}
	actions.record_stop = {
		name: 'Record: Stop',
		options: [],
		callback: () => write(self, () => self.lph.get(P.stopRec), { stop: true, queue: 'rec' }), // never dropped for being late
	}

	return actions
}

module.exports = { getActions }
