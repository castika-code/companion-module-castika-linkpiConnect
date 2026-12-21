// A small RGBA PNG writer and canvas for the drawn buttons (layout shapes, level
// meters). Adapted from Castika AudioStatus's encoder, with an alpha channel added
// so a picture can leave the button's own background colour showing through.
const { deflateSync } = require('node:zlib')

const CRC_TABLE = (() => {
	const table = new Int32Array(256)
	for (let n = 0; n < 256; n++) {
		let c = n
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		table[n] = c
	}
	return table
})()

function crc32(buffer) {
	let c = 0xffffffff
	for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
	return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
	const length = Buffer.alloc(4)
	length.writeUInt32BE(data.length, 0)
	const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
	const crc = Buffer.alloc(4)
	crc.writeUInt32BE(crc32(body), 0)
	return Buffer.concat([length, body, crc])
}

/** Encode 8-bit RGBA pixels (width * height * 4 bytes, top row first) as a PNG. */
function encodePng(width, height, pixels) {
	const stride = width * 4
	const raw = Buffer.alloc((stride + 1) * height)
	for (let y = 0; y < height; y++) {
		raw[y * (stride + 1)] = 0
		pixels.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
	}
	const header = Buffer.alloc(13)
	header.writeUInt32BE(width, 0)
	header.writeUInt32BE(height, 4)
	header[8] = 8 // bits per channel
	header[9] = 6 // colour type 6: RGBA
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', header),
		chunk('IDAT', deflateSync(raw, { level: 6 })),
		chunk('IEND', Buffer.alloc(0)),
	])
}

/** A transparent surface with the few primitives the buttons need. Colours are [r, g, b]. */
class Canvas {
	constructor(width, height) {
		this.width = width
		this.height = height
		this.pixels = Buffer.alloc(width * height * 4) // all transparent
	}

	rect(x, y, w, h, color) {
		const x0 = Math.max(0, Math.round(x))
		const y0 = Math.max(0, Math.round(y))
		const x1 = Math.min(this.width, Math.round(x + w))
		const y1 = Math.min(this.height, Math.round(y + h))
		for (let py = y0; py < y1; py++) {
			let o = (py * this.width + x0) * 4
			for (let px = x0; px < x1; px++) {
				this.pixels[o++] = color[0]
				this.pixels[o++] = color[1]
				this.pixels[o++] = color[2]
				this.pixels[o++] = 255
			}
		}
	}

	outline(x, y, w, h, color, t = 1) {
		this.rect(x, y, w, t, color)
		this.rect(x, y + h - t, w, t, color)
		this.rect(x, y, t, h, color)
		this.rect(x + w - t, y, t, h, color)
	}

	/** Paint `color` through an 8-bit coverage map (smooth text), blending at the edges. */
	stamp(x, y, w, h, coverage, color) {
		x = Math.round(x)
		y = Math.round(y)
		for (let gy = 0; gy < h; gy++) {
			const py = y + gy
			if (py < 0 || py >= this.height) continue
			for (let gx = 0; gx < w; gx++) {
				const px = x + gx
				const a = coverage[gy * w + gx]
				if (!a || px < 0 || px >= this.width) continue
				const o = (py * this.width + px) * 4
				const under = this.pixels[o + 3]
				if (!under) {
					// Over the transparent surface: the colour, as see-through as the edge.
					this.pixels[o] = color[0]
					this.pixels[o + 1] = color[1]
					this.pixels[o + 2] = color[2]
					this.pixels[o + 3] = a
					continue
				}
				for (let k = 0; k < 3; k++) this.pixels[o + k] = Math.round((color[k] * a + this.pixels[o + k] * (255 - a)) / 255)
				this.pixels[o + 3] = Math.max(under, a)
			}
		}
	}

	toBase64() {
		return encodePng(this.width, this.height, this.pixels).toString('base64')
	}
}

module.exports = { Canvas, encodePng }
