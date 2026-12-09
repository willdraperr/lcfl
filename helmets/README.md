One transparent PNG per team, named by the team's school name in lowercase with hyphens, for example `alabama.png`, `ohio-state.png`, `texas-am.png`. A team with no file shows `blank.png` instead.

Display size is 64 by 52 pixels, so files are 128 pixels wide for sharp screens. Different spellings from the odds and score feeds, such as USC or Miami, are mapped to these names in `index.html` under `HELMET_ALIAS`.

## Changing a helmet

Replace the file with one of the same name, either on github.com (open `helmets`, choose Add file, Upload files, drop the PNG in, commit) or by sending it to Claude, which converts GIFs to transparent PNGs and pushes them. A page reload may need a hard refresh (Ctrl+Shift+R) because browsers keep the old image for a while.
