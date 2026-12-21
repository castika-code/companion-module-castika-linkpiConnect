// The drawn button pictures. Both leave the top or bottom of the key free for the
// button's own text, and leave everything outside the drawing transparent so the
// button's background colour (green for the active layout) shows around it.
const { Canvas } = require('./png.js')

const SIZE = 72

// ---- A 3x5 dot font for the source names in the layout slots ----
const FONT = {
	A: '010101111101101', B: '110101110101110', C: '011100100100011', D: '110101101101110',
	E: '111100110100111', F: '111100110100100', G: '011100101101011', H: '101101111101101',
	I: '111010010010111', J: '001001001101010', K: '101101110101101', L: '100100100100111',
	M: '101111111101101', N: '110101101101101', O: '010101101101010', P: '110101110100100',
	Q: '010101101110011', R: '110101110101101', S: '011100010001110', T: '111010010010010',
	U: '101101101101111', V: '101101101101010', W: '101101111111101', X: '101101010101101',
	Y: '101101010010010', Z: '111001010100111', 0: '111101101101111', 1: '010110010010111',
	2: '110001010100111', 3: '110001010001110', 4: '101101111001001', 5: '111100110001110',
	6: '011100110101010', 7: '111001010010010', 8: '010101010101010', 9: '010101011001110',
	'-': '000000111000000',
}

/** Width in pixels of `text` at `scale` (3 dots per letter plus a 1-dot gap). */
function textWidth(text, scale) {
	return text.length ? (text.length * 4 - 1) * scale : 0
}

function text(c, str, x, y, scale, color) {
	let cx = x
	for (const ch of str) {
		const g = FONT[ch]
		if (g) for (let i = 0; i < 15; i++) if (g[i] === '1') c.rect(cx + (i % 3) * scale, y + Math.floor(i / 3) * scale, scale, scale, color)
		cx += 4 * scale
	}
}

/** Write `str` centred in an encoder, as large as fits; cut short when even 1x is too wide. */
function label(c, str, x, y, w, h, color) {
	let s = String(str || '').toUpperCase()
	let scale = textWidth(s, 2) <= w - 2 && 10 <= h - 2 ? 2 : 1
	while (s.length > 1 && textWidth(s, scale) > w - 2) s = s.slice(0, -1)
	if (5 * scale > h || textWidth(s, scale) > w) return
	text(c, s, Math.round(x + (w - textWidth(s, scale)) / 2), Math.round(y + (h - 5 * scale) / 2), scale, color)
}

// ---- Layout: the encoder's own slot geometry as a 16:9 thumbnail ----
const FRAME_BG = [25, 25, 25]
const FRAME_LINE = [120, 120, 120]
const SLOT_FILL = [80, 80, 80]
const SLOT_LINE = [235, 235, 235]
const LIVE_FILL = [200, 0, 0]
const EMPTY_FILL = [40, 40, 40]
const NAME = [255, 255, 255]

/**
 * A layout as the encoder draws it. `slots` are the encoder's positions, each
 * { x, y, w, h, index } as fractions of the picture (index = stacking order).
 * `live`: this is the layout on air, so its filled slots are red and carry the
 * names in `labels` (one per slot, in slot order; empty for an empty slot).
 */
function drawLayout(slots, { live = false, labels = [] } = {}) {
	const c = new Canvas(SIZE, SIZE)
	const fw = 64
	const fh = 36
	const fx = (SIZE - fw) / 2
	const fy = 6
	c.rect(fx, fy, fw, fh, FRAME_BG)
	const order = slots.map((p, i) => ({ p, i })).sort((a, b) => Number(a.p.index) - Number(b.p.index))
	for (const { p, i } of order) {
		const x = Math.round(fx + Number(p.x) * fw)
		const y = Math.round(fy + Number(p.y) * fh)
		const w = Math.max(3, Math.round(Number(p.w) * fw))
		const h = Math.max(3, Math.round(Number(p.h) * fh))
		const name = labels[i]
		// Without labels the slots are plain shape; with them, an unnamed slot is empty.
		c.rect(x, y, w, h, !labels.length ? SLOT_FILL : !name ? EMPTY_FILL : live ? LIVE_FILL : SLOT_FILL)
		c.outline(x, y, w, h, SLOT_LINE)
		// Names show before air too, so what a press will put on screen is seen first.
		if (name) label(c, name, x + 1, y + 1, w - 2, h - 2, NAME)
	}
	c.outline(fx, fy, fw, fh, FRAME_LINE)
	return c.toBase64()
}

// ---- Level meter, in the manner of Castika AudioStatus ----
// Per side:  L (alive lamp) ------ bar ------ (clip lamp), then the mix mode
// (OFF / ON / AFV) along the bottom. The name is the button's own text above.
//
// The encoder reports 0-96 per side; read as decibels above -96 (96 = 0 dBFS). The
// bar uses OBS's own meter scale and colours, as AudioStatus does: floored at
// -60 dB, the top 20 dB given a third of the bar, green below -20 dB, yellow
// to -9 dB, red above.
const BAR_EMPTY = [26, 26, 26]
const RED_LINE = [120, 40, 38]
const FLOOR = [110, 118, 112]
const PEAK_HOLD = [245, 245, 250]
const HATCH = [98, 98, 106]
const OUTLINE = [118, 118, 126]
const IDLE = [34, 34, 36]
const BANDS = [
	[76, 255, 76],
	[255, 255, 76],
	[255, 76, 76],
]
const GREY_LIT = [150, 150, 158]
const LETTER = [200, 200, 208]
const MODE = {
	live: { fill: [220, 0, 0], text: [255, 255, 255] }, // ON, or AFV with its picture on air
	armed: { fill: [255, 120, 0], text: [255, 255, 255] }, // AFV, waiting for its picture
	off: { fill: [110, 110, 110], text: [255, 255, 255] },
}

const FLOOR_DB = -60
const ALIGNMENT_DB = -20
const MAXIMUM_DB = -9
function at(value) {
	const db = Number(value) - 96
	const p = db <= ALIGNMENT_DB ? ((2 / 3) * (db - FLOOR_DB)) / (ALIGNMENT_DB - FLOOR_DB) : 2 / 3 + ((1 / 3) * (db - ALIGNMENT_DB)) / -ALIGNMENT_DB
	return p > 0 ? Math.min(1, p) : 0
}
const ALIGN_AT = at(96 + ALIGNMENT_DB)
const MAX_AT = at(96 + MAXIMUM_DB)
function band(f) {
	return f >= MAX_AT ? BANDS[2] : f >= ALIGN_AT ? BANDS[1] : BANDS[0]
}

// The side letters and the mode are drawn in Noto Sans, the face Companion uses
// for the button's own text (12 px and 14 px), pre-rendered.
const GLYPHS = require('./glyphs.js')
const glyphCache = {}
function glyph(word, px) {
	const key = `${word}@${px}`
	if (!(key in glyphCache)) {
		const g = GLYPHS[key]
		glyphCache[key] = g ? { w: g.w, h: g.h, a: Buffer.from(g.a, 'base64') } : null
	}
	return glyphCache[key]
}
/** Draw `word` centred in the encoder (x, y, w, h). */
function word(c, str, px, x, y, w, h, color) {
	const g = glyph(str, px)
	if (g) c.stamp(x + Math.round((w - g.w) / 2), y + Math.round((h - g.h) / 2), g.w, g.h, g.a, color)
}

function hatch(c, x, y, w, h) {
	for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) if ((px + py) % 5 === 0) c.rect(x + px, y + py, 1, 1, HATCH)
}

/**
 * The meter button.
 *   sides    [{ level, hold, alive, clip }] for L then R, on the encoder's 0-96 scale
 *   inMix    the source is in the mix that is sent; false draws the level grey
 *   reading  false: no signal, so the bars are hollow and hatched
 *   mode     'on' | 'off' | 'afv' | null (no mode strip, as on MIX OUT)
 */
function drawMeter({ sides = [], inMix = false, reading = true, mode = null }) {
	const c = new Canvas(SIZE, SIZE)
	const left = 7 // the margins AudioStatus keeps off the curve of the key cap
	const right = SIZE - 7
	// The name (the button's own text) on top, the mode under it in the middle,
	// the L / R meters along the bottom.
	const rows = mode ? [45, 56] : [28, 42]
	rows.forEach((y, k) => {
		const s = sides[k] || {}
		// Letter, alive lamp, bar and clip lamp all stand the same height: that of
		// the 12 px L / R.
		const h = 9
		word(c, k ? 'R' : 'L', 12, left, y, 7, h, inMix ? LETTER : OUTLINE)
		// Alive lamp: sound present on this side.
		c.rect(left + 9, y, 4, h, reading && s.alive ? (inMix ? BANDS[0] : GREY_LIT) : IDLE)
		// Clip lamp, held a while by the poller.
		c.rect(right - 4, y, 4, h, reading && s.clip ? (inMix ? BANDS[2] : GREY_LIT) : IDLE)
		// The bar, left to right.
		const x0 = left + 15
		const w = right - 6 - x0
		if (!reading) {
			c.outline(x0, y, w, h, OUTLINE)
			hatch(c, x0 + 1, y + 1, w - 2, h - 2)
			return
		}
		c.rect(x0, y, w, h, BAR_EMPTY)
		c.rect(x0 + Math.round((w - 1) * MAX_AT), y, 1, h, RED_LINE) // the line not to cross
		c.rect(x0, y, 2, h, FLOOR) // silence reads as a meter at rest
		const lit = Math.round((w - 1) * at(s.level))
		for (let i = 0; i < lit; i++) c.rect(x0 + i, y, 1, h, inMix ? band(i / (w - 1)) : GREY_LIT)
		if (s.hold > 0) c.rect(x0 + Math.round((w - 1) * at(s.hold)), y, 1, h, PEAK_HOLD)
	})
	if (mode) {
		const label = mode.toUpperCase()
		const look = mode === 'off' ? MODE.off : inMix ? MODE.live : MODE.armed
		const y = 20
		const h = 18
		c.rect(left, y, right - left, h, look.fill)
		word(c, label, 14, left, y, right - left, h, look.text)
	}
	return c.toBase64()
}

module.exports = { drawLayout, drawMeter }
