# Nimi 2D Studio

An independent managed desktop app for authoring listening motions and rigging layered artwork. [Using Studio](NIMI_APP.md) · [中文使用说明](NIMI_APP.zh.md)

## Develop

Use Node 24.24.x and pnpm 10.34.9 in this repository. No sibling checkout, rendering service, proprietary model or Cubism SDK is required to build. Keep personal assets and diagnostics outside tracked source.

This revision uses the per-turn timeout on streamed tool calls. The SDK 0.26.0 resolved by the registry lock lacks that field. For source development, supply the matching SDK and App Shell as complete local archives using the [platform upgrade guide](.agents/skills/nimi-app-lifecycle/references/upgrade-platform.md). Run `pnpm install` after setting the local overrides and keep the resulting workspace and lock changes out of Git. For a public build, wait for compatible registry packages and refresh the lockfile first.

```sh
pnpm install --frozen-lockfile
pnpm exec nimi-app check
pnpm test
pnpm exec nimi-app build --target desktop-universal
pnpm exec nimi-app pack --target desktop-universal --production
```

For local development, sign in to a compatible Nimi Home with Developer Mode enabled. Run `pnpm exec nimi-app dev --list-registrations` and resume the matching one with `pnpm dev -- --resume <selector>`. For a first registration, run `pnpm dev`.

Set `NIMI_TEST_VRM` to an authorized VRM 1.0 model with bone LookAt and a blink morph to run the real model round trip during tests. The optional geometric assertions target the Constraint Twist sample. Keep the body private. Store and deliver animations as glTF binary VRMA with a binding to the body SHA-256, the listening trigger and a return to neutral. The editor project and 2D rig document are private authoring representations.

## Integration

The author can enable motion proposals for the current project. In addition to Home operation grants, the caller needs the project UUID and revision shown in Studio. `motion.propose` takes `projectId`, a fresh `requestId` UUID, `revision` and a `lean` angle from 0 to 25 degrees. It saves a candidate. Review stays in Studio. A lost acknowledgement can be checked through `motion.receipt` using the original project and request IDs from the same consumer. Closing the project ends reception.

The application code is under the [MIT license](LICENSE). Model and artwork permissions are separate. No third-party character art is included.
