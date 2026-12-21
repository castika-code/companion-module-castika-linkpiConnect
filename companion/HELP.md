# Castika LinkpiConnect

Control a LinkPi ENC encoder from Companion: put push targets on and off air, cut the mix like a vision switcher, choose what the HDMI output shows, and check directly on the buttons whether each stream is actually live. This is a third-party module, not made by LinkPi.

## 1. Connection

- **Encoder IP address / Username / Password**: the LinkPi's address and web login (default admin / admin).
- **Detected on the encoder** shows the inputs the module found (HDMI, USB, NET…).
- Video input ports are named **HDMI In** / **SDI In** (numbered on models with more than one: HDMI In 1, HDMI In 2) to tell them apart from the outputs (**HDMI Out**), regardless of the name set on the LinkPi. That name is still available as a variable (`…_box_name`). USB and network inputs keep the LinkPi's name (USBCam, Net1).
- If the address and login are unchanged, saving the form keeps the current session, avoiding unnecessary re-authentication on a busy LinkPi.

## 2. Settings sync

The push targets live in two places: the **Push targets** in this form and the LinkPi's own **Push list**. Changes are not synced automatically.

| Choice | What Save does |
|---|---|
| NONE | Only saves this form. Nothing is written to the LinkPi. |
| SYNC TO LINKPI | Writes targets 1-10 to the LinkPi's Push list slots 1-10 (name as "[Companion] name", protocol, address + key, source). Every slot is left off air, and slots past 10 are switched off. Blocked while the LinkPi is pushing. |
| SYNC TO COMPANION | Reads the LinkPi's slots 1-10 into the targets here, replacing them. Use it after setting up or resetting the LinkPi by hand. |

Pick a direction and press **Save**. The sync runs once, then the choice returns to NONE. The result appears in the Companion log.

## 3. Push targets (1-10)

- **In use**: enables this target's fields and buttons. When turned off, the target is locked and never sent.
- **Name**: the name shown on the buttons.
- **Protocol**: RTMP (H.264), RTMP enhanced (H.265/AV1), WebRTC, TRTC.
- **URL / server** and **Stream key**: for RTMP, the two are joined as `URL/key`.
- **Source**:
  - *Follow Cut (Mix)*: sends the Mix, so it changes with the Cut and layout buttons. The Mix channel is switched on for it when you sync.
  - *HDMI In, Net1… (fixed)*: always sends that input. "(not encoded on the LinkPi)" means encoding is turned off for that input; enable it in the LinkPi web UI, otherwise the target won't transmit.
  - *As set on the LinkPi*: keeps the source already set on the LinkPi.

## 4. Other settings

- **Live poll / Config poll**: how often the live status and the configuration are read. The defaults are recommended.
- **Watched input**: selects which input the "Watched input" button monitors for signal.
- **Stalled alarm**: how long a stalled target flashes rapidly before turning solid orange (set to 0 to flash continuously).
- **Enable mix controls**: when turned off, hides the layout, cut and audio controls. Useful if you only push streams.

## 5. Presets

| Section | Buttons |
|---|---|
| RTMP Output (push) | PUSH ALL / STOP ALL, and one PUSH / STOP per target. Green = ready, orange = connecting, blinking red = live, grayed out = not in use. Targets on air also show their bitrate. |
| RTMP Output (push, Long Press 0.5s) | Same as above, but requires a 0.5 s hold to prevent accidental presses. |
| HDMI Output | One button per source for each HDMI output (two on models with HDMI Out 1 / 2): sends that source, including its audio, to that output. Yellow = the source currently on the output. |
| Status | On-air state and clock, CPU / memory / temperature, watched input. |
| Layout | Recalls the layout prepared on the LinkPi. The button displays a preview of the layout and turns red when it is on air. |
| Switcher | Cuts to a single source. Red = on screen, green = has signal, gray = no signal. Works while pushing. |
| Audio Level Meter | Audio level for each source and for the mix output. Press a source to cycle OFF / ON / AFV (audio follows video). Also includes a no-audio warning. |

## 6. Reading the colors

- **Green PUSH**: in use and ready.
- **Blinking red**: on air, with data flowing.
- **Orange**: started, but no data yet (connecting).
- **Yellow**: the source currently on the HDMI output.
- **Fast-flashing target**: active and pushing, but no data is reaching the destination (stalled).
- **NO AUDIO / NO VIDEO** on a target: its source has no audio or video, so the platform may reject the stream.
- **"hang" / memory warning**: the LinkPi has stopped responding or is running out of memory (see section 8).

## 7. Actions

- **Push**: PUSH ALL, STOP ALL, toggle, per-target PUSH / STOP or on air, and Auto-push on boot (the LinkPi's own autorun setting: when on, pushing starts automatically after the LinkPi boots).
- **HDMI Output**: Send source to output (an input, a network input or the Mix). This also switches the output on.
- **Mix**: Cut to source, recall layout, recall the prepared layout, set a slot's source, audio in mix, audio mode ON / OFF / AFV.
- **Record**: Start, Stop.

Variables are listed under Variables → Castika_LinkpiConnect: push state, bitrate per target, CPU, memory, mix source, layout, and per port:

- Inputs: `hdmi_in_1_…`, `hdmi_in_2_…`, `sdi_in_1_…` (video ports), `usb_1_…`, `net_1_…`. `…_name` is the name shown on the buttons, `…_box_name` the name set on the LinkPi.
- Outputs: `hdmi_out_1_…`, `hdmi_out_2_…` (ENC4), `vga_out_1_…`, each with `_name`, `_source` (`off` when the output is disabled) and `_resolution`.

The number is always included and follows the port order on the LinkPi, so buttons keep working across models. An HDMI port set to DVI mode is still `hdmi_out`.

## 8. Good to know

- **Reboot the LinkPi before a long broadcast.** Memory usage slowly climbs during encoding and streaming (measured on an ENC1V3 at roughly 1.8%/h while pushing and 0.6%/h without). When memory runs high, the LinkPi keeps pushing but refuses new logins from this module (seen at 79%); its web UI can still be used. The module keeps working as long as its current session stays alive, so do not restart Companion or the module while on air. Once you are off air, reboot the LinkPi before restarting either of them.
- After a reboot, the LinkPi may get a new IP address from your router. If the module does not reconnect, check the address and update it in the connection settings, or reserve a fixed address in the router.
- Set up the inputs (encoding, network sources) and the multi-view layout in the LinkPi web UI. This module switches between them but does not create them.
- If a read fails, the module retains the last known values, marks the device as unreachable, and reconnects automatically.
