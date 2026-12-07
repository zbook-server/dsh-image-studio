# dsh-image-studio

Local image generation and editing as a plugin for
[DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (`dsh`).
Compatible with dsh `0.2.3-alpha.4` (`engines.dsh`: `>=0.2.3-alpha.4 <0.3.0`).

## What it adds

- **Eight image tools** the model can call in any chat: `image_generate`,
  `image_edit`, `image_inpaint`, `image_variations`, `image_upscale`,
  `image_remove_background`, `image_describe` and `image_transform` (crop,
  rotate, resize, convert). Results are saved in the chat's Workspace under
  `images/`.
- **An in-chat image editor**: an Edit button on every chat image opens a modal
  with instruction edit, brush repaint, crop/rotate/resize, upscale, background
  removal, variations, a version tree, compare, and send-to-chat.

GPU jobs go through one queue per harness, and each job holds a lease on the
image server, so only one model set is in VRAM at a time.

## Requirements

- An **stable-diffusion.cpp-compatible image server** with the lease/control
  API this plugin speaks, such as the companion project `dsh-sd`
  (`sd-server` behind a small control server). Its URL and bearer token are
  plugin config (below).
- An **Ollama-compatible server** with a vision model (default `qwen3-vl:4b`)
  for `image_describe`. The plugin also asks it to unload loaded models
  (`/api/ps`, `/api/generate` with `keep_alive: 0`) before a GPU job.
- **rembg** for background removal: a Python venv with `rembg[cpu]` and the
  `u2net` model, configured by `rembgPython` and `rembgModelDir`. The plugin
  ships the script (`server/rembg.py`) and runs it under dsh's sandbox.
- dsh `0.2.3-alpha.4`.

## Install

In dsh: **Plugins > Add plugin**, paste the release tarball URL
`https://github.com/zbook-server/dsh-image-studio/releases/download/v0.1.0/dsh-image-studio-0.1.0.tgz`

or from a shell: `dsh plugin add <tarball URL>`.

Then set the plugin's config on its `image-studio` row (profile
`cordis.patch.yml` or a bundle patch):

```yaml
- id: image-studio
  config:
    sdControlURL: http://sd-host:7860        # image server
    sdTokenFile: /run/secrets/sd-token       # file holding its bearer token
    ollamaBaseURL: http://ollama-host:11434
    describeModel: qwen3-vl:4b
    rembgPython: /opt/rembg/bin/python3
    rembgModelDir: /opt/rembg/u2net
```

## Config

Every field has a default. The main ones:

| Field | Default | Meaning |
|---|---|---|
| `sdControlURL` | `http://127.0.0.1:7860` | image server origin |
| `sdTokenFile` | `/run/secrets/sd-token` | absolute path of a file with the server's bearer token |
| `ollamaBaseURL` | `http://127.0.0.1:11434` | Ollama-compatible server |
| `describeModel` | `qwen3-vl:4b` | vision model for `image_describe` |
| `rembgPython` | `/opt/rembg/bin/python3` | Python with `rembg[cpu]` |
| `rembgModelDir` | `/opt/rembg/u2net` | folder holding `models/u2net/u2net.onnx` (rembg's `U2NET_HOME`) |
| `rembgMaxMemoryBytes` | 3 GiB | address-space cap of the background-removal process |
| `defaultSize` / `retrySize` | 1024 / 768 | generated image edge |
| `turboSteps` / `kleinSteps` | 8 / 4 | sampling steps per model set |
| `inpaintModel` / `inpaintStrength` | `turbo` / 0.8 | repaint model and strength |
| `maxVariations` | 4 | variations per call |
| `upscaler` | `RealESRGAN_x4plus` | upscale model |
| `jobTimeoutMs`, `leaseTimeoutMs`, `leaseWaitTimeoutMs`, `requestTimeoutMs` | see `src/config.ts` | timeouts |

`src/config.ts` lists every field with its default and validation.

## Develop

```sh
npm ci --registry https://registry.npmjs.org   # dev dependencies: upstream's published 0.2.3-alpha.4 packages
npm run typecheck
npm test                                       # vitest
npm run build                                  # lib/ (host, client, typert)
```

## Release

Bump `version` in `package.json`, commit, then `npm run release`: it runs the
tests, builds, `npm pack`s, and creates the GitHub release `v<version>` with
the tarball attached (needs `gh` logged in with push rights).
