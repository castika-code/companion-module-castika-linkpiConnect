// The LPH endpoints the module uses, and the source names the mix exposes.

const P = {
	pushState: '/link/stream/get_platform_lives_state',
	pushConf: '/link/stream/get_platform_lives',
	setPush: '/link/stream/set_platform_lives',
	start: '/link/stream/start_platform_lives',
	stop: '/link/stream/stop_platform_lives',
	vi: '/link/system/get_vi_state',
	enc: '/link/encoder/get_enc_confs',
	setEnc: '/link/encoder/set_enc_chns',
	sys: '/link/system/get_sys_state',
	net: '/link/system/get_net_state',
	network: '/link/system/get_network',
	deflay: '/link/layout/get_deflay_confs',
	layout: '/link/layout/get_layout_confs',
	setLayout: '/link/layout/set_layout_confs',
	output: '/link/output/get_output_confs',
	setOutput: '/link/output/set_output_confs',
	startRec: '/link/record/start_rec',
	stopRec: '/link/record/stop_rec',
}

// The video sources a layout slot can hold and the audio sources the mix can
// carry, in the order the encoder's mix page lists them. The channel id each maps to
// is read from the encoder at run time; these are the labels and the fallback ids the
// capture session confirms, with "-1" the empty-slot placeholder the API uses.
const VIDEO_SOURCES = [
	{ id: '-1', label: 'none' },
	{ id: '0', label: 'HDMI In' },
	{ id: '1', label: 'USBCam' },
	{ id: '2', label: 'Net1' },
	{ id: '3', label: 'Net2' },
	{ id: '4', label: 'Net3' },
	{ id: '5', label: 'Net4' },
	{ id: '6', label: 'File' },
	{ id: '7', label: 'ColorKey' },
	{ id: '8', label: 'Image' },
]

const AUDIO_SOURCES = [
	{ id: 'line', label: 'Line Input' },
	{ id: 'usbmic', label: 'USB Mic' },
	{ id: '0', label: 'HDMI In' },
	{ id: '1', label: 'USBCam' },
	{ id: '2', label: 'Net1' },
	{ id: '3', label: 'Net2' },
	{ id: '4', label: 'Net3' },
	{ id: '5', label: 'Net4' },
	{ id: '6', label: 'File' },
	{ id: '7', label: 'ColorKey' },
	{ id: '8', label: 'Image' },
]

// The layout id used for a single, full-screen picture, for the switcher cut.
const SINGLE_LAYOUT_NAMES = ['单画面', 'single', 'Single', '单画面(full)']

module.exports = { P, VIDEO_SOURCES, AUDIO_SOURCES, SINGLE_LAYOUT_NAMES }
