---
description: "mining-workspace 组装组合包：一次 profile 安装就把矿山工作空间的八个 IAM 矿山插件带入 dsh --profile 表层。"
kind: "package-bundle"
---

# @deepseek-ai/iam-mining-workspace

[English](README.md) | 中文

## 概述

安装本组合包等于装齐整套矿山工作空间：导入、渲染、视图、品牌、算法桥接、能力锻造、应用发布与矿山仓库。本包自身不含代码；`cordis.patch.yml` 插入这八行，每行所属的包负责该插件。有图纸和矿山要处理的 profile 安装一次即可，不必逐行点名。`file:` 依赖只适合本地源码安装；发布到制品库时需要改为版本依赖。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 安装到 profile

```sh
pnpm dsh plugin --profile web add <repo>/IAM/plugin/profile/mining-workspace
```

装一个包等于装齐整套。`file:` 依赖随安装进入 profile，补丁再插入对应八行。安装前先构建八个插件包及 C++ 原生库；桥接包会携带匹配的 Python 绑定与内置工作流。运行时通过 `IAX_PLATFORM_ROOT` 或桥接插件的 `platformRoot` 指向含原生库构建产物的 IAX 根目录。

### 得到什么

八个插入行：`iam-import`、`iam-render`、`iam-views`、`iam-brand`、`iam-algorithm-bridge`、`iam-capability-forge`、`iam-app-publisher` 与 `iam-mining-repository`。补丁还会把预览面板的整文件上限提到 schema 允许的最大值，让真实的 `.iamh` 矿山能够打开。

-----

<a id="understand-the-implementation"></a>
## 了解实现

`src/index.js` 只有一句 `export {}`；`dsh.bundle.patch` 指向的 `cordis.patch.yml` 就是本包的全部实质。补丁既是插入行清单也是配置：`workspace-files` 行提高 `maxFileBytes`，插入列表把每个包各点名一次。

-----

<a id="further-exploration"></a>
## 进一步探索

- [作为 IAM Harness 插件的平台](../../iam/README.md)——本层安装的八个包。
- [组合包索引](../README.zh.md)——其他组合包及各自组合的内容。

-----

<a id="model-experience"></a>
## 模型体验

通过每条插入行所属的包间接产生影响，由各包负责其行的模型可见行为。

#### KV Cache 影响

组合包本身不添加任何请求前缀；每条插入行所属的包负责各自的缓存影响。

## 已知限制与延期工作

- **组合包只适合检出内安装**——`file:` 依赖只能从本地源码检出安装；发布到制品库时须改为八个已发布包的版本依赖。
- **必须先构建平台**——缺少八个插件包的构建产物和 C++ 原生库时，视图与桥接无法使用。
- **清单记录意图，不执行安装**——`packages/iam/manifest.json` 记录每个包的类别、来源与状态；在那里登记一个包并不会把它加入本组合包。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

**为什么用 JavaScript 而不是 TypeScript。** 这个包里没有任何逻辑。别的包要编译是因为它们有代码；为了产出 `export {}` 而养一个构建脚本，是在为一个空的东西付维护成本。如果它将来长出 `apply()`，就按邻居的样子改成 TypeScript。

**新增模块时。** `packages/iam/manifest.json` 是清单：插件包、类型、来源、状态都记在那里。新增一个包时先在那里登记一行，再决定要不要进这个 bundle——进 bundle 意味着「有工作空间的场景都需要它」，而不是「它已经能用了」。

</details>
