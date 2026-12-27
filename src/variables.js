// Variable definitions and the per-poll updater. Definitions are an object keyed
// by variable id; per-item variables are generated for however many platforms,
// slots and inputs the encoder reports.
const { hhmmss, resolution, netProtocol } = require('./util.js')

/** A push target's live protocol, read from the encoder's own type + enhanced flag. */
function protocolLabel(p) {
	if (!p) return '-'
	if (p.type === 'webrtc') return 'WebRTC'
	if (p.type === 'trtc') return 'TRTC'
	if (/^srt:/i.test(String(p.path || ''))) return 'SRT'
	return p.flvflags === 'ext_header' ? 'RTMP enhanced' : 'RTMP'
}

function defineVariables(state, enableMix) {
	const defs = {
		reachable: { name: 'Device reachable' },
		linkpi_link: { name: 'Module link to the LinkPi (ok / hang / down)' },
		linkpi_last_ok: { name: 'Last good read from the LinkPi (local time)' },
		pushing: { name: 'Pushing (live/idle)' },
		push_state: { name: 'Push state (IDLE/CONN/LIVE)' },
		elapsed: { name: 'Elapsed since push start' },
		total_kbps: { name: 'Total push rate (kb/s)' },
		target_count: { name: 'Number of targets' },
		cpu: { name: 'CPU usage' },
		mem: { name: 'Memory usage' },
		temp: { name: 'Core temperature' },
		device_ip: { name: 'Device IP' },
		watched_input_signal: { name: 'Watched input: signal' },
		watched_input_resolution: { name: 'Watched input: resolution' },
	}

	for (let i = 0; i < state.counts.platforms; i++) {
		const n = i + 1
		defs[`target_${n}_name`] = { name: `Target ${n}: name` }
		defs[`target_${n}_enabled`] = { name: `Target ${n}: enabled` }
		defs[`target_${n}_protocol`] = { name: `Target ${n}: protocol (RTMP/enhanced/WebRTC/TRTC)` }
		defs[`target_${n}_kbps`] = { name: `Target ${n}: rate (kb/s)` }
		defs[`target_${n}_up`] = { name: `Target ${n}: flowing` }
		defs[`target_${n}_url`] = { name: `Target ${n}: push URL` }
		defs[`target_${n}_source`] = { name: `Target ${n}: what it sends (e.g. Net1 (Cut) / HDMI (fixed))` }
		defs[`target_${n}_stream`] = { name: `Target ${n}: stream (main/sub)` }
		defs[`target_${n}_compatible`] = { name: `Target ${n}: RTMP mode (normal/enhanced)` }
		defs[`target_${n}_has_audio`] = { name: `Target ${n}: has audio` }
	}

	// Inputs are keyed by a stable slug (hdmi_in_1, sdi_in_1, usb_1, net_2, ...), not by position,
	// so a button's variable keeps pointing at the same physical input when the set
	// of inputs changes. The variable's description carries the encoder's current name.
	for (const ch of state.channels) {
		const s = ch.slug
		defs[`${s}_name`] = { name: `${ch.name}: name` }
		defs[`${s}_box_name`] = { name: `${ch.name}: name as set on the LinkPi` }
		defs[`${s}_type`] = { name: `${ch.name}: type (vi/usb/net)` }
		defs[`${s}_source`] = { name: `${ch.name}: source protocol (net: rtsp/rtmp/srt/...)` }
		defs[`${s}_signal`] = { name: `${ch.name}: signal` }
		defs[`${s}_resolution`] = { name: `${ch.name}: resolution` }
		defs[`${s}_status`] = { name: `${ch.name}: status` }
		defs[`${s}_enabled`] = { name: `${ch.name}: enabled` }
		defs[`${s}_alert`] = { name: `${ch.name}: NO SIGNAL / OFF (empty when fine)` }
	}
	defs.inputs_summary = { name: 'Inputs detected on the encoder (e.g. 2 HDMI · 1 SDI · 4 NET)' }
	const inKeys = state.inputKeys()
	for (const kind of Object.keys(state.inputCounts())) {
		defs[`${inKeys[kind]}_count`] = { name: `Number of ${kind.toUpperCase()} inputs on the encoder` }
	}
	// Outputs: hdmi_out_1, hdmi_out_2 (ENC4), vga_out_1.
	for (const o of state.outputs) {
		defs[`${o.slug}_name`] = { name: `${o.label}: port name` }
		defs[`${o.slug}_source`] = { name: `${o.label}: source shown (off when switched off)` }
		defs[`${o.slug}_resolution`] = { name: `${o.label}: resolution` }
	}

	if (enableMix) {
		// What the switcher is putting out now: the source cut to (single), or
		// MULTI and the layout's name.
		defs.mix_source = { name: 'Mix: what the Cut put out (e.g. Net1; MULTI <layout> when multi)' }
		defs.mix_source_id = { name: 'Mix: source channel id (empty when multi)' }
		defs.layout_name = { name: 'Current layout name' }
		defs.layout_id = { name: 'Current layout id' }
		defs.layout_count = { name: 'Number of layouts' }
		defs.audio_in_mix = { name: 'Audio sources in mix' }
		defs.audio_in_mix_count = { name: 'Audio sources in mix (count)' }
		defs.audio_has_sound = { name: 'Mix has audio' }
		for (let i = 0; i < state.counts.slots; i++) {
			const n = i + 1
			defs[`slot_${n}_source`] = { name: `Slot ${n}: source` }
			defs[`slot_${n}_source_id`] = { name: `Slot ${n}: source id` }
		}
	}

	return defs
}

/** The module's own link to the LinkPi: ok, hang (takes logins, drops sessions) or down. */
/**
 * scheme://host[:port] of an address, nothing after it: some addresses (WebRTC,
 * SRT, a key-only RTMP URL) carry a token or key in the path or query. Without a
 * scheme it could be a bare key, so nothing is shown; nor with an @ further on, when
 * what comes first may be a user name and password.
 */
function serverOnly(url) {
	const s = String(url || '').trim()
	const m = s.match(/^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#]*@)?([^/?#@]+)/i)
	return m && !s.slice(m[0].length).includes('@') ? m[1] + m[2] : ''
}

function linkVariables(state) {
	const at = state.lastOkAt ? new Date(state.lastOkAt) : null
	const p = (n) => String(n).padStart(2, '0')
	return {
		linkpi_link: state.sessionRefused ? 'hang' : state.reachable ? 'ok' : 'down',
		linkpi_last_ok: at ? `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}` : '',
	}
}

/** What the Mix is putting out: the source cut to, or MULTI and the layout's name. */
function mixNow(state) {
	if (state.isSingleLayout(state.curLayId) === false) return `MULTI ${state.curLayName}`.trim()
	const first = state.srcV[0] ?? '-1'
	return first === '-1' ? '' : state.mixSourceLabel(first)
}

function updateVariables(self, state, enableMix) {
	const total = state.speed.reduce((a, b) => a + b, 0)
	const values = {
		reachable: state.reachable ? 'yes' : 'no',
		pushing: state.pushing ? 'live' : 'idle',
		push_state: state.pushing ? (total > 0 ? 'LIVE' : 'CONN') : 'IDLE',
		elapsed: hhmmss(state.elapsedMs()),
		total_kbps: total,
		target_count: state.counts.platforms,
		cpu: state.cpu,
		mem: state.mem,
		temp: state.temp,
		device_ip: state.deviceIp,
	}

	const wch = state.channelById(self.config.watchedInput) || state.channels[0]
	if (wch && wch.type === 'vi' && wch.viIndex != null) {
		const v = state.viByChn(wch.id) || {}
		values.watched_input_signal = v.avalible ? 'yes' : 'no'
		values.watched_input_resolution = resolution(v)
	} else {
		values.watched_input_signal = '-'
		values.watched_input_resolution = wch ? wch.name : ''
	}

	for (let i = 0; i < state.counts.platforms; i++) {
		const n = i + 1
		const p = state.platforms[i] || {}
		const kbps = state.speed[i] || 0
		values[`target_${n}_name`] = self.targetLabel(i)
		values[`target_${n}_enabled`] = p.enable ? 'on' : 'off'
		values[`target_${n}_protocol`] = protocolLabel(p)
		values[`target_${n}_kbps`] = kbps
		values[`target_${n}_up`] = kbps > 0 ? 'yes' : 'no'
		// The server from the form, never the encoder path — that carries the stream key.
		values[`target_${n}_url`] = serverOnly(self.config[`target_${n}_url`])
		// A target on the Mix follows the Cut: show what the Mix is putting out.
		values[`target_${n}_source`] =
			state.mixId != null && Number(p.srcV) === state.mixId
				? `${mixNow(state) || 'Mix'} (Cut)`
				: p.srcV === 'close' || p.srcV == null
					? 'close'
					: `${state.sourceLabel(p.srcV)} (fixed)`
		values[`target_${n}_stream`] = p.stream || 'main'
		values[`target_${n}_compatible`] = p.flvflags === 'ext_header' ? 'enhanced' : 'normal'
		values[`target_${n}_has_audio`] = state.platformHasAudio(p) ? 'yes' : 'no'
	}

	for (const ch of state.channels) {
		const s = ch.slug
		values[`${s}_name`] = ch.name || s
		values[`${s}_box_name`] = ch.boxName || ''
		values[`${s}_type`] = ch.type || ''
		const proto = ch.type === 'net' ? netProtocol(ch.path) : ''
		values[`${s}_source`] = ch.type === 'net' ? proto : ch.type || ''
		let sig = '-'
		let res = '-'
		let status
		if (ch.type === 'vi' && ch.viIndex != null) {
			const v = state.viByChn(ch.id) || {}
			sig = v.avalible ? 'yes' : 'no'
			res = resolution(v)
			status = v.avalible ? res : 'no signal'
		} else if (ch.type === 'usb') {
			status = ch.enable ? 'on' : 'off'
		} else if (ch.type === 'net') {
			// The encoder exposes no live signal or frame-drop for a net input, only
			// whether it is enabled. When enabled, show the transport the path
			// carries (rtsp/rtmp/srt/...) so the operator can tell the inputs apart.
			status = ch.enable ? proto.toUpperCase() || 'on' : 'not enabled'
		} else {
			status = ch.enable ? 'on' : 'off'
		}
		values[`${s}_signal`] = sig
		values[`${s}_resolution`] = res
		values[`${s}_status`] = status
		values[`${s}_enabled`] = ch.enable ? 'on' : 'off'
		values[`${s}_alert`] = state.inputAlert(ch.id)
	}
	values.inputs_summary = state.inputSummary()
	const inKeys = state.inputKeys()
	for (const [kind, n] of Object.entries(state.inputCounts())) values[`${inKeys[kind]}_count`] = n
	for (const o of state.outputs) {
		values[`${o.slug}_name`] = o.label
		values[`${o.slug}_source`] = o.enable ? state.sourceName(o.src) ?? o.src ?? '' : 'off'
		values[`${o.slug}_resolution`] = o.resolution
	}

	if (enableMix) {
		values.mix_source = mixNow(state)
		const first = state.srcV[0] ?? '-1'
		values.mix_source_id = state.isSingleLayout(state.curLayId) === false || first === '-1' ? '' : first
		const shown = state.slotsShown()
		// Named only once the input list and the slot count are read too: a named layout with empty slots
		// means "nothing on screen" to a reader (the tally), not "not read yet".
		values.layout_name = state.channels.length > 0 && shown !== null ? state.curLayName : ''
		values.layout_id = state.curLayId
		values.layout_count = state.counts.layouts
		const names = state.srcA.map((id) => state.mixSourceLabel(id))
		values.audio_in_mix = names.join(', ')
		values.audio_in_mix_count = state.srcA.length
		values.audio_has_sound = state.srcA.length > 0 ? 'yes' : 'no'
		// Only the slots the current layout shows have a value: in single, slots 2
		// and on stay empty even though the LinkPi keeps them (for the multi recall).
		for (let i = 0; i < state.counts.slots; i++) {
			const n = i + 1
			const id = i < (shown ?? 0) ? (state.srcV[i] ?? '-1') : '-1'
			// '' until the input list is read (a bare channel id would match no input
			// name), for a source that is not in the list, and for an input switched off
			// on the LinkPi. slot_N_source_id still says what the slot holds.
			const ch = state.channelById(id)
			const shownHere = id !== '-1' && !!ch && ch.enable !== false
			values[`slot_${n}_source`] = shownHere ? state.mixSourceLabel(id) : ''
			values[`slot_${n}_source_id`] = id === '-1' ? '' : id
		}
	}

	Object.assign(values, linkVariables(state))
	self.setVariableValues(values)
}

module.exports = { defineVariables, updateVariables, linkVariables }
