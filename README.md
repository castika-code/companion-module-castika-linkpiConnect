# LinkPi Companion module (LinkPi Connect)

A **LinkPi Companion module** for **LinkPi ENC encoders**. **Castika LinkpiConnect** lets you control a LinkPi encoder from **Bitfocus Companion**, so you can run it from an **Elgato Stream Deck** or any other Companion surface. Third-party; not affiliated with LinkPi.

**This is a beta.** It has been tested on one device only; see [Tested on](#tested-on).

## What it does

- **Push targets:** put each RTMP push target (YouTube, Facebook, your own server…) on and off air, one by one or all together. WebRTC and TRTC targets are supported too.
- **Live state on the buttons:** see per target whether the stream is really going out, with its bitrate
- **Mix:** cut between inputs (HDMI, SDI, USB, and network streams such as SRT, RTSP or RTMP) and recall multi-picture layouts
- **HDMI output:** choose what goes to the HDMI output
- **Audio:** OFF / ON / AFV per input, with level meters
- **Status:** CPU, memory and temperature of the encoder
- **Sync:** copy the push targets from Companion to the LinkPi, or from the LinkPi to Companion, when you choose to

## Install

1. Download `castika-linkpiconnect-x.y.z.tgz` from [Releases](https://github.com/castika-code/companion-module-castika-linkpiConnect/releases).
2. In Companion, go to **Modules → Import module package** and choose the file.
3. Add a connection: search for **LinkPi** and pick **Castika LinkpiConnect**, then enter the encoder's IP address and its web admin login.

The module is not yet in Companion's built-in module list. We plan to submit it once it is stable.

## Use

See [companion/HELP.md](companion/HELP.md), also shown in Companion as the connection's help. Ready-made buttons are under **Presets**.

## Tested on

Only one device so far: our own **LinkPi ENC1V3** (firmware 5.4.0) with Companion 5.1. It has a single HDMI input, so switching between several HDMI inputs is not fully tested either. Other LinkPi ENC models (ENC1, ENC2, ENC5, ENC9 and others) use the same HTTP API and should work, but we have not been able to test them.

If something does not work, on any model, please [open an issue](https://github.com/castika-code/companion-module-castika-linkpiConnect/issues) with your LinkPi model, its firmware version and your Companion version.

## License

MIT
