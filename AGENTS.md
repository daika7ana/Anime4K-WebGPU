# AGENTS.md

TypeScript library (**`anime4k-webgpu-async`**) implementing real-time Anime4K upscaling,
denoising and deblurring as WebGPU compute pipelines. v3 is **ESM-only** (`"type": "module"`):
it ships a per-module ESM graph at `dist/**` plus type declarations — no UMD, no CJS, no CDN
global. There is **no unit test suite** — verification is the `check:*` harnesses via
`pnpm run verify` plus `pnpm exec tsc --noEmit`, run locally and in CI
(`.github/workflows/ci.yml`, Node 22/24 matrix on every push/PR). Rendering changes still need
the browser demo; there is no headless GPU path.

## Commands

```bash
pnpm install                      # pnpm (packageManager); pnpm-lock.yaml, no package-lock.json
pnpm run build                    # vite build (Vite 8 + Rolldown, config: vite.config.ts)
pnpm run verify                   # build + check:preset-parity + check:packaging + check:seams + lint + format:check
pnpm run dev                      # nodemon: rebuild on src/**/*.{ts,js,wgsl} change
pnpm run lint                     # eslint . (flat config: eslint.config.mjs)
pnpm run format                   # prettier --write . (Prettier owns formatting)
pnpm run format:check             # prettier --check . (also runs inside verify)
pnpm exec tsc --noEmit            # type-check src/ under TypeScript 6
pnpm run check:preset-parity      # legacy ModeA..ModeCA vs ComposedPipeline.fromPreset parity
pnpm run check:packaging          # exports self-ref + packaging + WGSL/dist integrity
pnpm run check:seams              # registry re-registration + PipelineChain epilogue lifecycle
```

- Package manager is **pnpm** (see `packageManager`; `pnpm-lock.yaml` is the only lockfile).
  The old `package-lock.json` was removed and is gitignored — **do not run `npm` commands in
  this repo**. pnpm settings (e.g. `allowBuilds` for the `unrs-resolver` postinstall) live in
  `pnpm-workspace.yaml`.
- `build` = `vite build` (Vite 8, whose default bundler is Rolldown with Oxc; config
  `vite.config.ts`). The library build uses `build.rolldownOptions.output.preserveModules`
  (`preserveModulesRoot: 'src'`) to emit a per-module ESM graph into `dist/**` (root entry
  `dist/index.js`), and `build.rolldownOptions.moduleTypes` to treat `.wgsl` as text. There is
  deliberately **no nested `dist/package.json`** (that would break `sideEffects` resolution).
  Declarations come from `unplugin-dts/vite` (`entryRoot: 'src'`, `outDirs: 'dist'`) with a
  `beforeWriteFile` hook that adds explicit `.js` extensions to emitted `.d.ts` specifiers and
  prepends `/// <reference types="@webgpu/types" />` to the four public entry declarations
  (`dist/index.d.ts`, `dist/engines/index.d.ts`, `dist/engines/anime4k/index.d.ts`,
  `dist/engines/anime4k/catalog.d.ts`).
  Build requires Node `^20.19.0 || >=22.12.0` (Vite 8's requirement; not declared in
  `package.json`). **`dist/` is gitignored build output — never edit or commit it**;
  `main`/`types` point there, so it only exists after a build.
- `verify` chains build, `check:preset-parity`, `check:packaging`, `check:seams`, `lint` and
  `format:check` — it does **not** run `tsc`, so run `pnpm exec tsc --noEmit` too for a real
  type-check. All `check:*` scripts `import()` the built `dist/**` graph, so **build first**.
  Re-run `check:preset-parity` after touching presets, the composer, or auto up/downscale logic
  (it compares construction traces, execution order, output dims and pass/dispatch traces across
  a ratio matrix). Re-run `check:packaging` after shader, `exports`, or entry-point changes (it
  asserts `exports` self-reference, `sideEffects`/no nested `dist/package.json`, catalog effects
  compiling through the lazy loaders, WGSL↔dist shader parity, `.js`-suffixed specifiers, and no
  `__awaiter` in `dist`). Re-run `check:seams` after touching the backend registry or
  `PipelineChain`'s deferred-epilogue handling.
- `scripts/` contains the parity/packaging/seams harnesses (`check-preset-parity.cjs`,
  `check-packaging.cjs`, `check-seams.cjs`), written as `.cjs` because the package is
  `"type": "module"`. Both `scripts/` and `vite.config.ts` are ESLint-ignored.
- `examples/` is excluded from `tsconfig.json` and the flat-config `ignores`; `scripts/` and
  `vite.config.ts` are ignored the same way. All of these are **not** type-checked or linted —
  don't rely on build/lint to catch issues there.
- ESLint 10 flat config (`eslint.config.mjs`) replaces the removed `.eslintrc.json` /
  `.eslintignore`: `@eslint/js` + `typescript-eslint` (`recommendedTypeChecked`) +
  `eslint-plugin-import-x` + `globals`, with type-aware linting via
  `parserOptions.projectService`. ESLint keeps logic rules only; `eslint-config-prettier` is
  layered last so Prettier owns formatting. `no-explicit-any`, `no-bitwise`, `no-unused-vars`,
  `import/extensions` and `class-methods-use-this` are relaxed/off.
- **Prettier owns formatting** (`.prettierrc.json`: `printWidth` 100, single quotes, semicolons,
  `trailingComma: "all"`, `arrowParens: "always"`, `lf`; ignores in `.prettierignore`):
  `pnpm run format` rewrites, `pnpm run format:check` gates. There is no competing stylistic
  ESLint plugin.
- `tsconfig`: TypeScript 6.0.x, `strict: true` but **`noImplicitAny: false`**, target **ES2020**,
  `moduleResolution: Bundler`. `skipLibCheck: true` is needed because TS 6.0.3's partial WebGPU
  `dom` library overlaps `@webgpu/types`; the full types remain a peer dependency. Declarations
  are emitted into `dist/` preserving the `src/` structure.

## Architecture

- Entry `src/index.ts` re-exports `./pipelines`, `./renderer`, `./engines`. The package is
  **ESM-only** (`"type": "module"`); the `exports` map exposes `.`, `./engines`,
  `./engines/anime4k`, `./engines/anime4k/catalog` and `./package.json`.
- **Tree-shaking invariant:** keep modules side-effect-free — no module-scope work (top-level
  reads/mutations/calls) and no nested `dist/package.json`. Either one makes bundlers retain
  modules and regresses `sideEffects: false`. Effect constructors are loaded through lazy
  per-effect dynamic imports (`src/engines/anime4k/constructors.ts`); keep new effects on that
  path. The Vite build preserves the per-module graph with `preserveModules`; do not let the
  config flatten to a single bundle, and keep `.wgsl` imports routed through `moduleTypes` as
  string modules.
- Pipelines implement `Anime4KPipeline` (`src/pipelines/interfaces.ts`):
  - `pass(encoder): Promise<void>` — **async, must always be awaited**.
  - `getOutputTexture()`, `updateParam(name, value)`.
  - optional `isCompute` + `recordCompute(pass)` + `getExecutionOrder()`.
- `recordPipelineList()` (`src/pipelines/recordPipelineList.ts`) is the execution path: it
  flattens composites via `getExecutionOrder()`, batches **consecutive** compute-only pipelines
  (`isCompute === true` + `recordCompute`) into one shared `GPUComputePassEncoder`, and falls
  back to `pass()` for render pipelines. New pipelines should expose `isCompute`/`recordCompute`
  so they join a shared pass.
- Layout: `src/pipelines/{restore,upscale,denoise,deblur,helpers,presets}/<Name>/index.ts` with
  WGSL in a sibling `shaders/`. New pipelines must be exported through the category barrel
  (`src/pipelines/<category>/index.ts`) and, for a new category, `src/pipelines/index.ts`.
- WGSL is imported as a plain string: `import x from './shaders/x.wgsl'`, typed by
  `declare module '*.wgsl'` in `src/type.d.ts`. Vite/Rolldown emits each as a
  `dist/**/*.wgsl.js` text module via `build.rolldownOptions.moduleTypes` (no bundler loader).
- Presets (`ModeA`…`ModeCA`) extend `PresetPipeline extends PipelineChain` and declare node
  order with `addNode` / `addUpscaleX2IfNeeded` / `addAutoDownscale`. `PipelineChain.add()` /
  `append()` advance the chain tail (threading intermediate textures) and register deferrals —
  construct nodes through them, never by binding the original input texture directly. `updateParam`
  is inherited from `PipelineChain`: it forwards to every child, skips a child that throws
  `UnsupportedParamError` (it does not own the param), and rethrows any other error.
- `dispose()` is optional on `Anime4KPipeline`: a node destroys the textures it allocated and never
  its input. `PipelineChain.dispose()` cascades; `render()` calls it on abort, on a superseding
  `render()`, on a video dimension change, on `device.lost`, after three consecutive frame
  errors, and when the `pipelineBuilder` throws.
- Two-stage effects use the optional `getDeferredPipeline` capability (`src/pipelines/interfaces.ts`):
  `PipelineChain.append()` registers it and runs the returned node once **after the last node**,
  threading the chain tail; `getExecutionOrder()` appends it last. `ClampHighlights` is the
  exemplar: its class is a stats-only pass-through (`getOutputTexture()` aliases the input) and
  `ClampHighlightsApply` is the deferred clamp at final resolution. Preserve this split — including
  the 5×5 local-max that intentionally includes the center tap — when touching chains.
- Auto up/downscale heuristics: `src/pipelines/helpers/AutoDownscale/index.ts`.
  `planAutoDownscale` deliberately returns `null` for target/native ratios in **[2.0x, 2.4x]**;
  this mirrors upstream preset behavior and must not be "fixed".

## Shader sources

- The WGSL sources are checked-in artifacts under `src/pipelines/**/shaders/`; they are not
  produced by the build. The upstream GLSL→WGSL porting script is no longer part of the
  repository.

## Gotchas

- `src/engines/` is the shipped algorithm-backend seam of the library: the backend
  contract/registry, the engine composer (`ComposedPipeline`), and the Anime4K
  backend/catalog/preset data. Engines are a separate ESM subpath entry (`./engines`,
  `./engines/anime4k`, `./engines/anime4k/catalog`) and are also root-exported for convenience.
  `src/engines/anime4k/catalog.ts` mirrors the (external) consuming extension's
  `AVAILABLE_EFFECTS` (`id`/`name`/`category`/`dimensionBehavior.scale`); that extension is not in
  this repo. CAS/Debanding/ColorAdjust are intentionally omitted (extension-owned custom effects).
  `Dimensions` is **deliberately not** re-exported from `src/engines/index.ts` — a second
  star-export would cause a TS2308 ambiguity with the root `Dimensions`. Do not re-add it.
- `Downscale` (and `AutoDownscale`) assume **display-encoded (sRGB)** input: the shader decodes →
  filters in linear light → re-encodes, so feeding a linear-light intermediate is wrong. Both are
  compute nodes writing `rgba16float`; their outputs need only `TEXTURE_BINDING | STORAGE_BINDING`
  (no `RENDER_ATTACHMENT`). The exact-2:1 path uses a deliberate 4-tap peaking kernel, not a bug.
- Name mismatch: npm package `anime4k-webgpu-async` vs repo `daika7ana/Anime4K-WebGPU-Async`
  (the v2 UMD global `anime4k-webgpu` was removed in 3.0.0). Public API changes require syncing
  `README.md` and `CHANGELOG.md` (Keep-a-Changelog + SemVer).
- `render()` (`src/renderer/index.ts`) waits for `loadeddata`, guards against re-entry on the
  same `<video>`, and needs a WebGPU-capable browser. Pipelines only sample `inputTexture`
  through bind groups, so `TEXTURE_BINDING` alone is required (see README);
  `RENDER_ATTACHMENT`/`STORAGE_BINDING` apply to *output* textures.
