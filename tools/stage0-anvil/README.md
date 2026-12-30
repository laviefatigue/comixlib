# ComixLibrary Studio · Stage 0 Anvil

Local SQLite-backed Studio (Proof of Concept — [live interactive demo](https://comixlib.laviefatigue.com)) for chapter order, ribbon panels, clean plates, dialogue and scene wikis, entity reference webs, and the Universe Graph. The original Stage 0 locked HARD -> gated panels -> verified ledger -> wiki pipeline remains available. Requires Node >= 22.5 and Python 3.13; install `python -m pip install -r tools/stage0-anvil/requirements.txt` (Pillow, numpy, scipy). Zero npm runtime dependencies.

## Standalone BYOK Vision Indexing

- Run `node tools/stage0-anvil/comix-vision-index.mjs --series-dir library/<Your_Series> --chapters ch001 --provider ollama|gemini|openai [--model <name>] [--batch-size 4] [--dry-run] [--compile]` to index ribbon panels directly from the CLI with your own API key (`OPENAI_API_KEY`, `GEMINI_API_KEY`) or local Ollama / OpenAI-compatible endpoint (`OLLAMA_BASE_URL`, `OPENAI_BASE_URL`) — no IDE agent runtime required.

## Static Interactive Showcase

From the repository root run `node tools/stage0-anvil/export-showcase.mjs --series-dir library/<Your_Series> --chapters ch001,ch002 --out dist/showcase` (or `npm run export:showcase --prefix tools/stage0-anvil`) to build a static showcase bundle. Passing `--series-dir` selects the series folder, and `--chapters` selects a comma-separated list of `chNNN` chapters (omitting `--chapters` exports all discovered `chNNN` chapters in `--series-dir`). Image defaults are panel width 1000px, thumbnail width 320px, and panel quality 84; override with `--out`, `--max-width`, `--thumb-width`, and `--quality`. Serve `dist/showcase/` over HTTP; it is read-only, with catalog, entity, graph and wiki JSON plus locally transcoded WebP images. No databases or source-lock metadata are copied.

## Commands (single entrypoint: `cli.mjs`)

    node cli.mjs queue init         --series-dir <dir> --out-dir <outDir> --chapters ch115,ch116
    node cli.mjs queue drop         --out-dir <outDir> [--series-dir <dir>] [--list <file.txt|file.json>] [<url-or-path> ...]
    node cli.mjs queue run          --out-dir <outDir> [--series-dir <dir>] [--max-retries 3] [--retry-delay-ms 500] [--concurrency 2] [--download-cmd <template>] [--timeout-ms 30000] [--min-dim 150] [--max-height 3600] [--chunk-size 24] [--dry-run] [--json]
    node cli.mjs queue retry-failed --out-dir <outDir> [--chapters ch115,ch116] [--json]
    node cli.mjs queue status       --out-dir <outDir> [--json]
    node cli.mjs queue mark         --out-dir <outDir> --chapter <ch> --state INDEXED_PARTIAL|INDEXED_COMPLETE
    node cli.mjs slice-gate     --series-dir <dir> --out-dir <outDir> --chapter <ch>
                                [--min-dim 150] [--max-height 4200] [--chunk-size 24]
    node cli.mjs merge-validate --out-dir <outDir> --chapter <ch> --entities <canonical_entities.json>
                                [--continuity <continuity_rules.json>]
    node cli.mjs wiki-build     --out-dir <outDir> --entities <canonical_entities.json>
                                --chapters ch115,ch116 [--allow-partial]

Exit codes: 0 ok · 1 domain failure · 2 usage/operational error.

## State machine (`<outDir>/queue_state.json`, atomic write + rename, protected by `queue.lock`)

    QUEUED -> DOWNLOADING -> DOWNLOADED -> SLICE_GATED -> INDEXED_PARTIAL -> INDEXED_COMPLETE -> VERIFIED_LOCKED -> WIKI_PUBLISHED
           \-> SLICE_GATED (local_dir / pre-staged seriesDir)
           \-> DOWNLOAD_FAILED / SLICE_FAILED / VALIDATION_FAILED (fail-closed, exact errors recorded; reset via queue retry-failed)

`VERIFIED_LOCKED` is unreachable without merge-validate proof carrying `hard_errors: 0`.
Locked chapters are immutable: re-slicing and re-validating are refused.

## Pipeline contracts

1. **slice-gate** (read-only on `<series>/<ch>/01_derived_hards/`):
   - drops fragments with `width < min_dim or height < min_dim` -> `dropped_fragments.json`
   - copies clean panels byte-verbatim -> `01_gated_hards/GATED_EVT_NNNN.png`
   - splits mega-strips at the cleanest gutter seam: row-transition energy + row variance
     scanned in a +/-350px window around each target cut (a 900x19022 strip slices well under 2s)
   - emits `gated_manifest.json` (sha256, part_index/part_total, y_start/y_end, source mapping)
     and balanced sharded `chunks/plan_01.json..plan_KK.json` (<= chunk_size, disjoint
     `chunks_out/chunk_NN.json` write paths for parallel sighted indexers)
   - the Node wrapper independently re-hashes every emitted PNG before declaring success
2. **chunk ledgers** (`chunks_out/chunk_NN.json`, written by sighted indexers):
   `{ schema, chapter, chunk_id, events: [{ gated_event_id, track_a_happening, track_b_said }] }`
   - `track_a_happening`: `status: VLM_SIGHTED_VERIFIED`, meaningful `literal_action` (>=12 chars,
     no boilerplate), `appears_in[]`, `state_commits[] {entity_id, state_key, state_value}`,
     `pov_appearances[] {entity_id, costume_state, shot_scale, pov_angle, action_or_expression}`
   - `track_b_said`: `status: VLM_VERBATIM_VERIFIED | SILENT_ACTION_VERIFIED` (never OCR_EXTRACTED),
     `utterances[] {speaker, delivery, verbatim_text, mentioned_entities?}`
3. **merge-validate** (fail-closed): 100% coverage exactly-once, strict contract above,
   watermark patterns (`asurascans|surascans|asura.gg|discord|m7med|.com/`), OCR-corrupt
   tokens (`5WOZP`, `F0Rces`, `K/LL/N`, `€`/`Ø` in words) unless `source_typo_verified: true`,
   taxonomy (only characters speak; Narrator/Offscreen_Voice are non-diegetic), plus
   declarative continuity rules:
   - `forbidden_state_before_event` — e.g. Balzak `helmet=off` cannot appear before a
     `helmet=dropping` commit unless `initial_states` carries the prior chapter ending state
   - `forbidden_entity_in_chapter_range` — e.g. Gordon cannot appear in a locked 1v1 duel span
     without an entry `state_commit` at or before the appearance
4. **wiki-build**: refuses unless all requested chapters are locked (`--allow-partial` visibly
   stamps exclusions `UNVERIFIED_EXCLUDED`); emits canonical entity pages under strict buckets
   (`characters/ weapons/ locations/ factions/ abilities/ unidentified/ chapters/`), zero alias
   pages, the three separated sections per page, plus `STORY_GUIDE.json` and
   `POV_ATLAS_INDEX.json` (real artist crops grouped `costume_state -> pov_angle -> shot_scale`).

## Comix Source Adapter (Event-Driven Pass 0–4 -> DUP v2)

Keeps downstream schema consumers 100% comic-agnostic by fulfilling the D7 per-panel contract and D8
evidence-backed character/item bank inside `stage0-anvil` and exporting standard
`dup.mjs check --stage packet`-valid DUP v2 `01-model-packet/` folders:

    node cli.mjs panel.sliced       --chapter-dir <dir> [--series <name>] [--chapter <ch>] [--slice] [--max-height 4200] [--min-edge 150] [--skip-watermark-scan] [--json]
    node cli.mjs panel.observed     --chapter-dir <dir> (--observations <file|dir> | --bootstrap-from-ledger <ledger.json>)
                                    [--registry <entity_resolution_registry.json>] [--allow-non-agnostic] [--json]
    node cli.mjs panel.wikilinked   --chapter-dir <dir> [--registry <entity_resolution_registry.json>] [--ledger <ledger.json>] [--window 5] [--json]
    node cli.mjs chapter.review     --chapter-dir <dir> [--series <name>] [--chapter <ch>] [--json]
    node cli.mjs entity.dup_harvest --chapter-dir <dir> --entity <Entity_Id> [--unit-id <slug>] [--kind prop|sprite|image|plate]
                                    [--title <title>] [--out-world <dir>] [--extra-crops <dir>] [--max-drift 18]
                                    [--min-fg-frac 0.08] [--max-aspect 3.4] [--min-confidence 0.80]
                                    [--verify-dup <path/to/dup.mjs>] [--no-rembg] [--force] [--json]

Key guarantees:
- **Pass 0 (`panel.sliced`)**: Inventories/slices real hard panels, records SHA-256 + dimensions, and scans corners for scanlation watermark banners (e.g. purple ASURASCANS pills).
- **Pass 1 (`panel.observed`)**: Fail-closed closed enums for `shot_scale`, `pov_angle`, `visibility`, and `role`; rejects free-text descriptors, unknown fields, watermark leaks, `[[wikilink]]` leakage, and canonical registry IDs/names in strict agnostic mode.
- **Pass 2 (`panel.wikilinked`)**: Sliding-window entity resolution (odd window size, verified against passing Pass 1 validation) emitting per-image `02_canon_wiki_index/panels/EVT_XXXX.md` pages with `[[wikilinks]]` and `index.md`.
- **Pass 3 (`chapter.review`)**: Single-session chapter review packet (`chapter_review_packet.{json,md}`) verifying exact SHA-256 coverage across Pass 0–2, D7 panel contract, D8 evidence-backed entity bank, and visual corner watermarks; exits non-zero (1) on `NEEDS_REVIEW`.
- **Pass 4 (`entity.dup_harvest`)**: Runs fixed `flat_ink_extractor.py` (preserves small high-contrast feature colors such as icy-blue eyes with measured zero magenta substitution + adaptive thin-line ink on jawline/nose/hair + corner watermark detection + dHash64 deduplication), routes frames into 7 canonical POV buckets (`photos/<bucket>/`) vs `outliers/` quarantine with ZERO silent outlier promotion, emits `coverage-map.{json,md}`, `contact-sheet.png`, `<unit>-schematic.svg`, and DUP v2 `unit.json` (merged on re-harvest) + `01-model-packet/contract.json`.

## Tests

    node --test tools/stage0-anvil/test/*.test.mjs

## Files

    cli.mjs                           entrypoint
    lib/fs-util.mjs                   atomic JSON writes, strict reads, sha256
    lib/entities.mjs                  canonical entity registry + alias resolution + buckets
    lib/ingest.mjs                    drop-list parser, zero-dep downloader, custom hook & isolated batch runner
    lib/queue.mjs                     resumable queue state machine + stale-aware queue.lock
    lib/slice_gate.py                 deterministic PIL slicer (read-only on sources)
    lib/slice-gate.mjs                python discovery + independent output verification
    lib/validate-ledger.mjs           coverage/contract/watermark/OCR/taxonomy/continuity gate
    lib/wiki-build.mjs                wiki + STORY_GUIDE.json + POV_ATLAS_INDEX.json compiler
    lib/panel-enums.mjs               strict closed POV/scale/visibility enum validator + POV-bucket/outlier router
    lib/adapter-events.mjs            Pass 0-3 event-driven verbs (panel.sliced -> observed -> wikilinked -> chapter.review)
    lib/dup-harvest.mjs               Pass 4 entity.dup_harvest POV-bucket + outlier-quarantine DUP v2 exporter
    lib/flat_ink_extractor.py         fixed flat albedo + protected feature colors + adaptive thin-line ink extractor v2
    test/fixtures_gen.py              synthetic PNG fixtures (junk fragment, mega-strips)
    test/stage0-anvil.test.mjs        end-to-end Stage 0 slicer/queue/validator/wiki test suite
    test/comix-source-adapter.test.mjs  Comix Source Adapter Pass 0-4 + extractor v2 + dup.mjs check test suite
