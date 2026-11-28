---
description: "The mining-workspace assembly bundle: one profile install brings the eight IAM mining plugins of a mining workspace into a dsh --profile surface."
kind: "package-bundle"
---

# @deepseek-ai/iam-mining-workspace

English | [中文](README.zh.md)

## Summary

Installing this bundle installs the whole mining workspace: import, render, views, brand, algorithm bridge, capability forge, app publisher and repository. The package carries no code of its own; its `cordis.patch.yml` inserts the eight rows, and each row's package owns that plugin. A profile that has drawings and mines to work with installs it once instead of naming each row. The `file:` dependencies suit a local source install; a published bundle needs versioned dependencies instead.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

### Install into a profile

```sh
pnpm dsh plugin --profile web add <repo>/IAM/plugin/profile/mining-workspace
```

Installing one package installs the whole set. The `file:` dependencies enter the profile with the install, and the patch inserts the matching eight rows. Build the eight plugin packages and their C++ native libraries before installing; the bridge package carries the matching Python bindings and built-in workflows. At runtime, `IAX_PLATFORM_ROOT` or the bridge plugin's `platformRoot` points at an IAX root whose build output holds the native libraries.

### What you get

The eight inserted rows: `iam-import`, `iam-render`, `iam-views`, `iam-brand`, `iam-algorithm-bridge`, `iam-capability-forge`, `iam-app-publisher` and `iam-mining-repository`. The patch also raises the preview pane's complete-file cap to the schema maximum so a real `.iamh` mine opens.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

`src/index.js` is a single `export {}`; `cordis.patch.yml`, named by `dsh.bundle.patch`, is the whole of the package's substance. The patch is both a list of inserted rows and configuration: the `workspace-files` row raises `maxFileBytes`, and the insert list names each package once.

-----

<a id="further-exploration"></a>
## Further Exploration

- [The platform as IAM Harness plugins](../../iam/README.md) — the eight packages this layer installs.
- [Bundle package map](../README.md) — the other bundles and what each one composes.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through each inserted row's package, which owns that row's model-facing behavior.

#### KV Cache effect

The bundle itself adds no request prefix; each inserted row's package owns any cache effect.

## Known Limitations and Deferred Work

- **The bundle is checkout-local** — its `file:` dependencies install only from a local source checkout; publishing to an artifact repository requires versioned dependencies on the eight published packages.
- **The platform must be built first** — installing without the eight plugin builds and the C++ native libraries leaves the views and bridge unusable.
- **The manifest records intent, not the install** — `packages/iam/manifest.json` lists each package's kind, origin and status; adding a package there does not add it to this bundle.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

**Why JavaScript rather than TypeScript.** The package has no logic. Other packages compile because they have code; nursing a build script to emit `export {}` pays maintenance cost for an empty thing. If it grows an `apply()`, convert it to TypeScript the way its neighbours are.

**Adding a module.** `packages/iam/manifest.json` is the inventory: plugin packages, kinds, origins and status are recorded there. When adding a package, register a row there first, then decide whether it belongs in this bundle — belonging to the bundle means "every workspace scenario needs it", not "it works now".

</details>
