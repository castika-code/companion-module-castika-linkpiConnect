// The connection form, grouped into sections with help text and dividers. Fields
// added in a later version are empty on older connections, so init fills them
// with saveConfig. Each push target is its own group; its fields show only while
// its "In use" switch is on, to keep the form short.
const { Regex } = require('@companion-module/base')

// How many push-target slots the form offers. The encoder itself takes any number of
// targets (added in its own Push page); the form owns the first TARGET_SLOTS of
// them by position — their name (Companion-only), protocol, URL, key and enable —
// and the module forces every target beyond them off so "Start all" stays
// predictable.
const TARGET_SLOTS = 10

const PROTOCOLS = [
	{ id: 'rtmp', label: 'RTMP (H.264)' },
	{ id: 'rtmp_enhanced', label: 'RTMP enhanced (H.265/AV1)' },
	{ id: 'webrtc', label: 'WebRTC' },
	{ id: 'trtc', label: 'TRTC' },
]

const SYNC_CHOICES = [
	{ id: 'none', label: 'NONE' },
	{ id: 'to_linkpi', label: 'SYNC TO LINKPI' },
	{ id: 'to_companion', label: 'SYNC TO COMPANION' },
]

const DEFAULTS = {
	host: '',
	username: 'admin',
	fastPoll: 1000,
	slowPoll: 5000,
	watchedInput: 0,
	alarmSeconds: 0,
	enableMix: true,
	sync: 'none',
}

function heading(id, value, isVisibleExpression) {
	const f = { type: 'static-text', id, label: '', value, width: 12 }
	if (isVisibleExpression) f.isVisibleExpression = isVisibleExpression
	return f
}

/** The inputs the encoder reported, counted by kind, for a line in the form. */
function detectedInputs(channels) {
	if (!channels || !channels.length) return 'Inputs are read from the encoder once it connects.'
	const counts = {}
	for (const c of channels) {
		const kind = String(c.kind || c.type).toUpperCase()
		counts[kind] = (counts[kind] || 0) + 1
	}
	const line = Object.entries(counts)
		.map(([k, n]) => `${n} ${k}`)
		.join(' · ')
	return `**Detected on the encoder:** ${line}`
}

function getConfigFields(channels, config = {}) {
	// Option id is the encoder's channel id (a permanent slot), not the list position, so
	// a saved "watched input" keeps pointing at the same physical input.
	const inputChoices = channels && channels.length ? channels.map((c) => ({ id: c.id, label: c.name })) : [{ id: 0, label: 'HDMI In' }]
	// What a target sends: the Mix (follows the Cut), one input fixed, or left as
	// the LinkPi has it.
	const sourceChoices = [
		{ id: 'keep', label: 'As set on the LinkPi' },
		{ id: 'mix', label: 'Follow Cut (Mix)' },
		// Every input stays listed, so a choice saved earlier stays valid when the
		// LinkPi changes (a reset, an encode switched off) and the form can still be
		// saved. Only an input the LinkPi encodes sends anything on its own; the rest
		// are marked.
		...(channels || [])
			.filter((c) => c.type !== 'mix')
			.map((c) => ({ id: String(c.id), label: c.enable !== false && c.vcodec !== 'close' ? `${c.name} (fixed)` : `${c.name} (fixed — not encoded on the LinkPi)` })),
	]
	// Companion refuses to save a form holding a value its list lacks. Before the
	// LinkPi has answered there is no input list, and that is just when the address
	// may need correcting (it changed after a reboot), so every saved choice is
	// always offered, under its number until its name is known.
	const keepSaved = (choices, value, label) => {
		if (value == null || value === '' || choices.some((c) => String(c.id) === String(value))) return
		choices.push({ id: value, label })
	}
	for (let i = 1; i <= TARGET_SLOTS; i++) {
		const v = config[`target_${i}_source`]
		keepSaved(sourceChoices, v, `Input ${v} (saved; name shown once connected)`)
	}
	keepSaved(inputChoices, config.watchedInput, `Input ${config.watchedInput} (saved; name shown once connected)`)
	const fields = [
		heading('sec_conn', '### Connection\nThe encoder\'s address and web login. The defaults are admin / admin.'),
		{ type: 'textinput', id: 'host', label: 'Encoder IP address', width: 8, regex: Regex.IP },
		{ type: 'textinput', id: 'username', label: 'Username', width: 4, default: DEFAULTS.username },
		{ type: 'secret-text', id: 'password', label: 'Password', width: 4 },
		heading('sec_detected', detectedInputs(channels)),

		heading(
			'sec_sync',
			"---\n### Settings sync\nThe push targets live in two places: the targets below and the LinkPi's own Push list. Changes are not synced automatically. To sync, pick a direction and press **Save**. The sync runs once, then the choice returns to NONE.\n- **SYNC TO LINKPI** writes targets 1-10 below (name, protocol, address, key, source) into the LinkPi's Push list slots 1-10, all off air. Blocked while the LinkPi is pushing.\n- **SYNC TO COMPANION** reads the LinkPi's Push list slots 1-10 into the targets below, replacing them. Changes made to the targets in this form in the same save are lost."
		),
		{ type: 'dropdown', id: 'sync', label: 'Settings sync', width: 6, default: 'none', choices: SYNC_CHOICES },

		heading(
			'sec_targets',
			'---\n### Push targets\nUp to 10 targets, matching the LinkPi\'s Push list slots 1-10 (SYNC TO LINKPI switches off any slot past 10). Changes here reach the LinkPi only with **SYNC TO LINKPI** above. **In use** opens a target\'s fields and lets the buttons put it on air; switched off, the target is locked and never sent, whatever button is pressed. Saving this form never starts a broadcast — going on air is done with the buttons. The name shows only in Companion (the encoder slot is stamped "[Companion] name"). **Source** decides what a target sends: *Follow Cut* sends the Mix, so it changes with the Cut and layout buttons (every target on Follow Cut sends the same picture); a fixed input always sends that input, whatever is cut. The LinkPi has one Mix, so a Cut changes every Follow-Cut target together and none of the fixed ones.'
		),
	]
	for (let i = 1; i <= TARGET_SLOTS; i++) {
		// The Enabled toggle is always shown, so every target's on/off is visible at a
		// glance; its detail fields open only while it is on.
		const vis = `$(options:target_${i}_enable)`
		fields.push(heading(`sec_t${i}`, `---\n#### Target ${i}`))
		fields.push({ type: 'checkbox', id: `target_${i}_enable`, label: 'In use', width: 12, default: false, disableAutoExpression: true })
		fields.push({ type: 'textinput', id: `target_${i}_name`, label: 'Name (shown in Companion)', width: 8, isVisibleExpression: vis })
		fields.push({ type: 'dropdown', id: `target_${i}_protocol`, label: 'Protocol', width: 12, default: 'rtmp', choices: PROTOCOLS, isVisibleExpression: vis })
		fields.push({ type: 'textinput', id: `target_${i}_url`, label: 'URL / server', width: 8, isVisibleExpression: vis })
		fields.push({ type: 'secret-text', id: `target_${i}_key`, label: 'Stream key', width: 4, isVisibleExpression: vis })
		// An address nobody can take apart: said here, where it can be put right.
		const address = String(config[`target_${i}_url`] || '').trim()
		if (address && !/^[a-z][a-z0-9+.-]*:\/\//i.test(address))
			fields.push({ ...heading(`sec_t${i}_scheme`, `⚠ **Target ${i}: the address must start with rtmp:// (or srt://, https:// …).** As it is, a key in it cannot be told apart and stays readable in the URL field.`), isVisibleExpression: vis })
		fields.push({ type: 'dropdown', id: `target_${i}_source`, label: 'Source', width: 8, default: 'keep', choices: sourceChoices, isVisibleExpression: vis })
		fields.push({ type: 'secret-text', id: `target_${i}_login`, label: 'Login user:password (only if the server asks)', width: 4, isVisibleExpression: vis })
	}

	fields.push(
		heading('sec_poll', '---\n### Polling\nHow often the live state and the configuration are read. Larger numbers ease an idle encoder.'),
		{ type: 'number', id: 'fastPoll', label: 'Live poll (ms)', width: 4, min: 250, max: 10000, default: DEFAULTS.fastPoll },
		{ type: 'number', id: 'slowPoll', label: 'Config poll (ms)', width: 4, min: 1000, max: 60000, default: DEFAULTS.slowPoll },
		{ type: 'dropdown', id: 'watchedInput', label: 'Watched input', width: 4, default: 0, choices: inputChoices },
		{
			type: 'number',
			id: 'alarmSeconds',
			label: 'Stalled alarm: flash rapidly for (s), 0 = continuously',
			width: 6,
			min: 0,
			max: 60,
			default: DEFAULTS.alarmSeconds,
		},

		heading('sec_mix', '---\n### Mix\nTurn off if you only push and never switch the mix, to hide the layout and audio controls.'),
		{ type: 'checkbox', id: 'enableMix', label: 'Enable mix controls', width: 12, default: DEFAULTS.enableMix },
		// Per-source audio modes (ON / OFF / AFV), set by the audio buttons. Hidden,
		// but a form field, so saving this form keeps them.
		{ type: 'textinput', id: 'audio_modes', label: 'Audio modes', width: 12, default: '', isVisibleExpression: 'false' },
		// The layout last arranged on the encoder, recalled by the Layout button. Hidden.
		{ type: 'textinput', id: 'prepared_layout', label: 'Prepared layout', width: 12, default: '', isVisibleExpression: 'false' },
		// Which encoder the two above belong to (a short hash of its serial number). Hidden.
		{ type: 'textinput', id: 'encoder_id', label: 'Encoder', width: 12, default: '', isVisibleExpression: 'false' }
	)
	return fields
}

/** Map a form protocol choice onto the encoder's target type + enhanced flag. */
function protocolToBox(choice) {
	if (choice === 'rtmp_enhanced') return { type: 'normal', flvflags: 'ext_header' }
	if (choice === 'webrtc') return { type: 'webrtc', flvflags: '' }
	if (choice === 'trtc') return { type: 'trtc', flvflags: '' }
	return { type: 'normal', flvflags: '' } // rtmp / default
}

/** The settings a connection made on an older version is missing, for saveConfig. */
function missingDefaults(config) {
	const missing = {}
	for (const [k, v] of Object.entries(DEFAULTS)) {
		if (config[k] === undefined || config[k] === null || config[k] === '') {
			if (k === 'host') continue
			missing[k] = v
		}
	}
	// Give the per-target fields their defaults on a connection made before they
	// existed, so the dropdowns are valid and the empty-row hiding has a value to
	// test against.
	for (let i = 1; i <= TARGET_SLOTS; i++) {
		if (config[`target_${i}_protocol`] === undefined) missing[`target_${i}_protocol`] = 'rtmp'
		if (config[`target_${i}_enable`] === undefined) missing[`target_${i}_enable`] = false
		if (config[`target_${i}_url`] === undefined) missing[`target_${i}_url`] = ''
		if (config[`target_${i}_name`] === undefined) missing[`target_${i}_name`] = ''
		if (!config[`target_${i}_source`]) missing[`target_${i}_source`] = 'keep'
	}
	return missing
}

module.exports = { getConfigFields, missingDefaults, DEFAULTS, TARGET_SLOTS, protocolToBox }
