# Castika LinkpiConnect

Control a LinkPi ENC encoder from Companion: put push targets on and off air, cut the mix like a vision switcher, choose what the HDMI output shows, and check directly on the buttons whether each stream is actually live. This is a third-party module, not made by LinkPi.

## 1. Connection

- **Encoder IP address / Username / Password**: the LinkPi's address and web login (default admin / admin; a blank password is sent as admin).
- **Detected on the encoder** shows the inputs the module found (HDMI, USB, NET…).
- Video input ports are named **HDMI In** / **SDI In** (numbered on models with more than one: HDMI In 1, HDMI In 2) to tell them apart from the outputs (**HDMI Out**), regardless of the name set on the LinkPi. That name is still available as a variable (`…_box_name`). USB and network inputs keep the LinkPi's name (USBCam, Net1).
- If the address and login are unchanged, saving the form keeps the current session, avoiding unnecessary re-authentication on a busy LinkPi.

## 2. Settings sync

The push targets live in two places: the **Push targets** in this form and the LinkPi's own **Push list**. Changes are not synced automatically.

| Choice | What Save does |
|---|---|
| NONE | Only saves this form. Nothing is written to the LinkPi. |
| SYNC TO LINKPI | Writes targets 1-10 to the LinkPi's Push list slots 1-10 (name as "[Companion] name", protocol, address + key, source). Every slot is left off air, and slots past 10 are switched off. **A slot whose target has no address here is emptied on the LinkPi**, so read the LinkPi first with SYNC TO COMPANION if it already holds targets. Blocked while the LinkPi is pushing, and refused when no target here has an address. If a target here has the same address as the LinkPi's but no Stream key, the LinkPi's key is kept. |
| SYNC TO COMPANION | Reads the LinkPi's slots 1-10 into the targets here, replacing them. Targets new here are set to In use; one you had switched off stays off. Use it after setting up the LinkPi by hand. Refused when the LinkPi has no target with an address but the form does. |

Pick a direction and press **Save**. The sync runs once, then the choice returns to NONE. The result appears in the Companion log.

## 3. Push targets (1-10)

- **In use**: enables this target's fields and buttons. When turned off, the target is locked and never sent: PUSH also switches off, on the LinkPi, any target that is not in use here. STOP takes off only the target pressed; STOP ALL takes off every one. While no target is in use at all, the buttons that go on air do nothing (STOP ALL still stops the LinkPi's push), and a greyed-out target button never changes anything. A target that is on air although it is not in use here (switched off here during the broadcast, or started on the LinkPi) shows STOP, and a press takes it off air.
- **Name**: the name shown on the buttons.
- **Protocol**: RTMP (H.264), RTMP enhanced (H.265/AV1), WebRTC, TRTC.
- **URL / server** and **Stream key**: joined as `URL/key` when a key is given (RTMP, WebRTC and TRTC alike). SYNC TO COMPANION splits a LinkPi address the same way: the last part of its path goes to Stream key. If the server asks for a user name and password, put them in **Login** as `user:password`; an address saved or read as `rtmp://user:password@server/…` is taken apart this way by itself. Put any token or key in the Stream key field, not in the URL: the URL is shown in the form and in the target's variable (server part only).
- **Source**:
  - *Follow Cut (Mix)*: sends the Mix, so it changes with the Cut and layout buttons. When you sync to the LinkPi with a target in use on Follow Cut, the Mix channel is switched on.
  - *HDMI In, Net1… (fixed)*: always sends that input. "(not encoded on the LinkPi)" means encoding is turned off for that input; enable it in the LinkPi web UI, otherwise the target won't transmit.
  - *As set on the LinkPi*: keeps the source already set on the LinkPi.

Until a changed address or key is synced, the LinkPi keeps sending to the old one. The connection status then turns yellow and names the target.

## 4. Other settings

- **Live poll / Config poll**: how often the live status and the configuration are read. The defaults are recommended.
- **Watched input**: selects which input the "Watched input" button monitors for signal.
- **Stalled alarm**: how long a stalled target flashes rapidly before turning solid orange (set to 0 to flash continuously).
- **Enable mix controls**: when turned off, hides the layout, cut and audio controls, and removes the mix and slot variables (`mix_…`, `slot_N_…`). Useful if you only push streams.

## 5. Presets

| Section | Buttons |
|---|---|
| RTMP Output (push) | One PUSH / STOP per target. Green = ready, orange = connecting, blinking red = live, grayed out = not in use, or not read from the LinkPi yet. Targets on air also show their bitrate. |
| RTMP Output (push, Long Press) | The same, but each requires a 0.5 s hold to prevent accidental presses. PUSH ALL / STOP ALL is only here, with a 1 s hold, as it starts or ends every broadcast at once. The hold is a setting of the button, not of the action: a button you build yourself with *Push: STOP ALL* acts at once unless you give it a hold too. A PUSH ALL / STOP ALL button placed from an earlier version of this module may still act at a touch: replace it with this one. |
| HDMI Output | One button per source for each HDMI output (two on models with HDMI Out 1 / 2): sends that source, including its audio, to that output. Yellow = the source currently on the output. |
| Status | On-air state and clock, CPU / memory / temperature, watched input. |
| Layout | Recalls the layout prepared on the LinkPi. The button displays a preview of the layout and turns red when it is on air. |
| Switcher | Cuts to a single source. Red = on screen, green = has signal, gray = no signal. **NO SIGNAL** or **OFF** (switched off on the LinkPi) appears under the name; a press cuts to it all the same. Works while pushing. |
| Audio Level Meter | Audio level for each source and for the mix output. Press a source to cycle OFF / ON / AFV (audio follows video). With AFV, a cut to a picture without sound (ColorKey, Image) can leave the mix with no audio source at all; on some models the push then fails, so keep one source ON. Also includes a no-audio warning. |

## 6. Reading the colors

- **Green PUSH**: in use and ready. A press only ever starts: a target that is already on air (started from the web page, say) stays on. A second press while the start is still under way cancels it. For 1.5 seconds after a STOP a press does not start anything, so a double press on STOP is safe. The same goes for a broadcast that has just ended by itself or from the web page.
- **Gray PUSH**: what is on air has not been read from the LinkPi yet (just started, or the link is down). A press does nothing. The action *Push: STOP ALL* works all the same.
- **Gray STOP**: the target was on air when last seen, but the LinkPi, or its list of targets, does not answer any more. A press still tries to stop it; if that fails, STOP ALL ends the whole push.
- **Blinking red**: on air, with data flowing.
- **Orange**: started, but no data yet (connecting).
- **Yellow**: the source currently on the HDMI output.
- **Fast-flashing target**: active and pushing, but no data is reaching the destination (stalled).
- **No audio / no video warning**: add the feedbacks *Push: Target has no audio* or *Push: Target has no video* to a target button to turn it orange when its source is switched off on the LinkPi, or is not encoding audio or video. A push without audio is refused.
- **"hang" / memory warning**: the LinkPi has stopped responding or is running out of memory (see section 8).

## 7. Actions

- **Push**: PUSH ALL, STOP ALL, toggle, per-target PUSH / STOP or on air, and Auto-push on boot (the LinkPi's own autorun setting: when on, the LinkPi starts pushing by itself after it boots, to the targets that are switched on at that time; STOP ALL and SYNC TO LINKPI switch every target off).
- **HDMI Output**: Send source to output (an input, a network input or the Mix). This also switches the output on.
- **Mix**: Cut to source, recall layout, recall the prepared layout, set a slot's source, audio in mix, audio mode ON / OFF / AFV.
- **Record**: Start, Stop.

Variables are listed under Variables, under this connection's label: push state, bitrate per target, CPU, memory, mix source, layout, and per port:

- Inputs: `hdmi_in_1_…`, `hdmi_in_2_…`, `sdi_in_1_…` (video ports), `usb_1_…`, `net_1_…`. `…_name` is the name shown on the buttons, `…_box_name` the name set on the LinkPi. `…_alert` is `NO SIGNAL`, `OFF` or empty when the input is fine, for a button of your own. The LinkPi does not report the signal of a network input, so there it reads `NO SIGNAL?` while the picture stands still and there is no sound, which a still slide does too.
- Outputs: `hdmi_out_1_…`, `hdmi_out_2_…` (ENC4), `vga_out_1_…`, each with `_name`, `_source` (`off` when the output is disabled) and `_resolution`.

The number is always included and follows the port order on the LinkPi, so buttons keep working across models. An HDMI port set to DVI mode is still `hdmi_out`.

## 8. Good to know

- **Reboot the LinkPi before a long broadcast.** Memory usage slowly climbs during encoding and streaming (measured on an ENC1V3 at roughly 1.8%/h while pushing and 0.6%/h without). When memory runs high, the LinkPi keeps pushing but refuses new logins from this module (seen at 79%); its web UI can still be used. The module warns from 75% memory. The module keeps working as long as its current session stays alive, so do not restart Companion or the module while on air. Once you are off air, reboot the LinkPi before restarting either of them.
- After a reboot, the LinkPi may get a new IP address from your router. If the module does not reconnect, check the address and update it in the connection settings, or reserve a fixed address in the router. The audio modes and the prepared layout are kept when it is the same LinkPi on a new address, and cleared when it is another one.
- Set up the inputs (encoding, network sources) and the multi-view layout in the LinkPi web UI. This module switches between them but does not create them.
- An HDMI input without a signal sends the LinkPi's own "NO SIGNAL" picture. An input that is switched **OFF** on the LinkPi sends no picture at all: cut to it alone while on air and the push stops until you cut to another source (seen on an ENC1V3). Switch on the inputs you plan to use before the show.
- If the LinkPi stops answering, the module keeps the last known values in the variables, turns the push buttons gray, shows the LinkPi as unreachable (connection status, the `reachable` and `linkpi_link` variables, and the *Device: Unreachable* and LINKPI status feedbacks) and reconnects automatically.
