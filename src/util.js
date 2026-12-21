// Small shared helpers.

function pad2(n) {
	return String(n).padStart(2, '0')
}

/** Milliseconds as HH:MM:SS. */
function hhmmss(ms) {
	const s = Math.max(0, Math.floor(ms / 1000))
	return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`
}

/** An input's mode as e.g. 1920x1080p50, or a word when there is none. */
function resolution(vi) {
	if (!vi || !vi.avalible) return 'no signal'
	const scan = vi.interlace ? 'i' : 'p'
	return `${vi.width}x${vi.height}${scan}${vi.framerate}`
}

/** The label a source id carries in a table, or the id itself if unknown. */
function labelFor(id, table) {
	const hit = table.find((s) => String(s.id) === String(id))
	return hit ? hit.label : String(id)
}

/**
 * The transport a net input pulls from, read from its source path. The encoder
 * reports every network input as type "net" regardless of protocol, so the
 * scheme of the configured path is the only hint of what it actually carries
 * (rtsp, rtmp, srt, udp, http). An NDI source is picked in the encoder UI and has no
 * URL scheme, so a scheme-less path is reported as empty, not guessed.
 */
function netProtocol(path) {
	if (!path) return ''
	const m = /^([a-z0-9]+):\/\//i.exec(String(path).trim())
	return m ? m[1].toLowerCase() : ''
}

module.exports = { hhmmss, resolution, labelFor, netProtocol }
