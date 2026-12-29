# rigol-web

A web front panel for Rigol DS1000Z and MSO1000Z oscilloscopes (DS1054Z, DS1074Z, DS1104Z).
It needs Python 3.9 or later and nothing else.

![Standard page: three channels on one grid with cursors, measurements below, and channel and trigger controls on the right](docs/standard.png)

It comes with two pages: the standard one above and a [Tek-style one](#tek-style-page). The screenshots
show simulated signals.

    python3 server.py SCOPE_ADDRESS

The page opens at http://localhost:8054/. The scope shows its address under
Utility > IO Setting > LAN Conf. The scope's front panel keeps working, and the page follows
changes made there within about 6 seconds.

By default only this computer can open the page. `--listen 0.0.0.0` lets other computers on the
network use it. There is no password, so do that only on a network you trust.

## Tek-style page

http://localhost:8054/tek/ is a second page for people used to Tektronix scopes. It has the same
functions, laid out the way current Tektronix touchscreen scopes do it:

![Tek-style page: four channels stacked in separate strips, settings badges along the bottom, results on the right](docs/tek.png)

- A bar along the bottom has a badge for each channel, Horizontal, Trigger and Acquisition. Click a badge
  to select it, double-click it to open its settings, or scroll on it to change its scale or level.
- Measurements and cursor readouts are badges on the right. Double-click one to change or delete it.
- Stacked gives each channel its own strip of the screen; Overlay draws them on one grid.
- Vertical position is in divisions, and the trigger level keeps its voltage when the vertical scale changes.
- Channel 4 is green, as on a Tektronix scope. On the Rigol itself it is blue.

![Tek-style page with the Trigger settings menu open](docs/tek-menu.png)

Help on that page lists the mouse and keyboard controls. Both pages can be open at once, but they share one
list of measurements in the server, so the last page to change its list decides which values update.

## Mouse and keyboard

These are for the standard page.

| Do this | To change |
|---|---|
| Scroll on the plot | time/div |
| Shift + scroll | V/div of the selected channel |
| Drag the plot sideways / up or down | time position / selected channel position |
| Drag a marker at the plot edge | ground, trigger level, trigger time |
| Double-click a marker | center it; for the trigger level, middle of the signal |
| Click a trace | select its channel |
| Space, S, F, C | run/stop, single, force trigger, cursors |
| 1 to 4 | select a channel; press again to hide it |
| Arrow keys | time/div and V/div |

## Limits

- Only one program can use the scope's network interface at a time. The scope gives replies to whichever
  program reads first, so close other scope software. Several browser pages on one server are fine.
- The traces are the scope's 1200-point screen data, not its full memory. CSV files hold the same data.
- The scope takes 0.5 to 1 second to apply a vertical or trigger change. The page moves the trace at once
  and corrects it when the scope answers.
- Each extra channel slows updates, because the scope needs about 0.2 s to switch its data source.
- Measurements also appear along the bottom of the scope's own screen.
- Only the edge trigger can be set here. Math, FFT, zoom, reference traces and protocol decoding are
  still on the front panel.

## How it works

`server.py` keeps one VXI-11 connection (`vxi11.py`) to the scope and serves the page in `static/`.
VXI-11 is used instead of the raw socket on port 5555 because these scopes corrupt raw-socket commands
that arrive while they are busy with the previous one.
