// One colour scheme for every button, broadcast-style:
//   red    = live / on air (the push states blink red <-> black)
//   orange = connecting, or a problem (stalled, no signal, no audio, too hot)
//   green  = armed / standby (ready to go, not live yet)
//   yellow = the source routed to a video output (HDMI out), like an aux bus
//   black  = off / idle
const { combineRgb } = require('@companion-module/base')

module.exports = {
	WHITE: combineRgb(255, 255, 255),
	BLACK: combineRgb(0, 0, 0),
	GREY: combineRgb(110, 110, 110),
	GREEN: combineRgb(0, 153, 0),
	RED: combineRgb(220, 0, 0),
	ORANGE: combineRgb(255, 120, 0),
	YELLOW: combineRgb(230, 190, 0),
}
