# ComixLibrary

**Try the live demo:** [comixlib.laviefatigue.com](https://comixlib.laviefatigue.com)

Just a fun pet project / proof of concept I wanted to try building.

The goal was to see if I could make a wiki as rich as Tolkien or the Stormlight Archive, except for whatever comic or webtoon I'm reading. Rereading chapters is always great, but sometimes I just want to check the wiki to see what happened and jump straight to that exact moment so I can reread from there. We remember the best moments of a story that stick with us, not what chapter or page number they were on.

## What's in the demo

### Reading across instead of scrolling forever

The main view lays the whole comic out horizontally instead of making you scroll down forever. Underneath each panel you get quick notes on what's happening, plus filters for chapters, tags, and characters.

![Horizontal comic strip view](docs/screenshots/01-story-strip.webp)

### Panel details and cutouts

Click any panel to see who's in it, what's going on, and cutouts of characters or items highlighted right on the art.

![Panel inspector showing highlighted character and cutout](docs/screenshots/02-inspector-cutout.webp)

### Built-in cutting tool

There's a slicing tool you can play with right in the browser without installing anything. Click **Try Slicing a Panel** to auto-detect panel gaps or drag your own cut lines, then hit **Run Split** to see the comic parsed into separate panels right in the strip (just for your session, resets on refresh).

![In-browser panel slicing tool](docs/screenshots/03-cutting-sandbox.webp)

### Character web and wiki

The graph and wiki keep track of every person, weapon, place, and quote across chapters. Look something up, see where else it shows up, and jump right back to that exact panel in the story.

![Character and object web view](docs/screenshots/04-universe-graph.webp)

## Running it yourself

You'll need:
- **Node.js >= 22.5** (uses Node's built-in SQLite, so no `npm install` needed)
- **Python 3.13** with Pillow, numpy, and scipy:
  ```sh
  python -m pip install -r tools/stage0-anvil/requirements.txt
  ```

### Open the local app
```sh
node tools/stage0-anvil/story-lineup.mjs --series-dir library/<Your_Series>
```

### Index panels with your own model or API key
```sh
node tools/stage0-anvil/comix-vision-index.mjs --series-dir library/<Your_Series> --chapters ch001 --provider ollama|gemini|openai --compile
```
Use your own key (`OPENAI_API_KEY` or `GEMINI_API_KEY`), or point it at a local Ollama or OpenAI-compatible server (`OLLAMA_BASE_URL` or `OPENAI_BASE_URL`). In the local app's settings you can also hook up Anthropic (`ANTHROPIC_API_KEY`) or LM Studio.

### Export a static copy
```sh
node tools/stage0-anvil/export-showcase.mjs --series-dir library/<Your_Series> --out dist/showcase
```
Serve `dist/showcase/` over HTTP (opening `index.html` straight from `file://` won't work). You can pass `--chapters ch001,ch002` to only export certain chapters, or tweak image sizes with `--max-width`, `--thumb-width`, and `--quality`.

### Run the tests
```sh
node --test tools/stage0-anvil/test/*.test.mjs
```

If you want all the CLI flags and pipeline details, they're in [tools/stage0-anvil/README.md](tools/stage0-anvil/README.md).

## Quick note

This is just a proof-of-concept pet project, not a real product. If you run it locally, your comics, database, and API keys stay on your own machine (they're all in `.gitignore`). If you export a static copy to put online, only export stuff you have permission to share.
