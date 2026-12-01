# AppPublisher — 把能力发布成桌面 APP

一个 host-only `tool` 插件：把工作区里**已冻结**的能力（`.iax/workflows/<name>/`）
连同基础可执行文件、`bridge.py`、绑定和 Python 运行时复制成一个可移植文件夹，
并可选把不依赖模型的**插件功能**（导入、渲染）生成为随包工作流。

**能力是数据，发布就是一次文件复制。** 第二个 APP 不需要重新构建，只是换一份
选择；安装包、签名、升级和卸载都不在这一步，输出是一个文件夹（可选再压成 zip）。

| 工具 | 做什么 | 不做什么 |
|---|---|---|
| `iam_app_publish` | 围绕 `IamMining`（默认）或 `IamDrawing` 组装发布目录并写 `iam-app.json`；`functions` 选中的插件功能一并生成为工作流 | 不构建、不冻结、不运行能力 |

发布目录的形状：

```
<out>/
  IamMining.exe + IamDrawing.exe + 同目录 DLL   （两个查看器都带：结果属于哪类就用哪个）
  IamImportTool.exe / IaxDrawingImportTool.exe  （选中 import-document 时）
  IamNativeHeadlessMining.exe                   （选中 render-document 时）
  Fonts/  resource/                  （部署里存在时）
  workflows/<name>/manifest.json + workflow.py  （冻结能力 + 生成的应用功能）
  python/bridge.py
  python/vendor/iam_algorithms
  python/vendor/iam
  python-runtime/                   （可移植解释器）
  workspace/
  iam-app.json                       （Ribbon 描述，schema 1）
  publish.json                       （工作流、哈希与验收证据的回执）
```

## 规则

- **只有 active 的流程能发布。** draft 会被拒绝：它还没填完，平台本身也拒绝运行；
  manifest 缺少标题/说明、输入对话框画不出来、程序文件不存在，都是拒绝。
  发布前还会核对 `manifest.source_sha256`：程序在冻结后被改过，发布被拒绝；
- **验收证据也是发布门控。** manifest 声明了 `acceptance_checks` 时，必须带
  `acceptance_evidence`，且 `passed` 为真、逐条 verdict 通过、check id 与 manifest 一致；
  证据里的结果文件必须仍在 workspace 内、sha256 与冻结时一致。结果被删、被改，或
  manifest 只有检查没有证据（门控前的旧冻结），都在写发布目录之前被拒绝，重新冻结即可。
  没有 `acceptance_checks` 的流程不受这条影响。发布只验证证据，不改写 manifest；
  验证过的证据原样写进 `publish.json` 的 `workflows[].acceptanceEvidence`，与回执里的
  两个哈希一起构成发布时的验收记录。
  工作区里的 capability lock 会随能力复制到 `workflows/<name>/lock.json`。
- **`workflows` 的顺序就是 Ribbon 顺序，`workflows` 与 `functions` 一起构成发布选择。**
  `iam_app_publish` 不猜选择：两个字段少一个，工具不发布，而是返回 `needs_selection`
  和候选清单（流程带 active/draft/unreadable，插件功能带 id 与标题），由模型带着
  清单去问用户（`ask_user_question`）——除非对话本身已经确定了选择。`[]` 表示
  这一类不要；两边都是 `[]` 不是发布，而是再要一次选择。只有操作者直接运行的
  `dsh app publish` 保留命令行语义：省略 `--workflows` 发布全部 active 流程，
  省略 `--functions` 一个功能都不加。
- **`out` 按 workspace 解析，且必须留在 workspace 内**；workspace 根、`.git`、
  `.iax`、`.agents` 下的任何路径都不能作为目标，能力根目录本身及其祖先也不能。
  已存在且非空的目录需要 `force` 才替换。发布先在目标旁的暂存目录组装，成功后
  换入；中途失败不会动已经发布的旧应用。发布全程持有
  `<workspace>/.iax/locks/workspace.lock`；另一个 freeze/publish 正在运行时，
  最多等待 60 秒后明确拒绝，而不是并发写同一份能力或产物。
- 发布出的 APP 通过 `python/bridge.py` 直接运行流程：**不需要 Harness 安装，也不需要模型端点**。
  目录里的 `publish.json` 是运行端的完整性回执：原生运行端有它时会启用
  `--verify-package --isolate --trusted-package`，哈希不符的能力被拒绝运行。
  同一份回执也让原生端把 `workflows`/`workspace`/`python`/`bridge`/`pythonPath`
  限制在应用目录内，清除 `PYTHONHOME`/`PYTHONSTARTUP`，并拒绝超过 16 MiB 的
  workflow stdout；stderr 只保留尾部 1 MiB。
- **成功运行后直接打开成果。** 结果里的 `run.result_path` 或 `artifacts[]` 指向
  `.iam/.iamh/.iamp` 时，APP 自动用对应的查看器打开它（当前 exe
  类型不符时用目录里的另一个），用户不需要手工去找文件；CSV/JSON/PNG 这类查看器
  画不了的结果仍留在结果对话框里（渲染功能的路径与尺寸写在结果里）。两个 exe 都在
  发布目录内，发布时缺一个就拒绝。
- 运行时必须自带流程 `import` 的包（例如 numpy）；平台自己的 `iam/`、`iam_algorithms/`
  和 `bridge.py` 由发布器复制，不会从目标机借用。
- 相对路径与解释器都不猜：缺哪个就点名哪个。

## 插件功能：不依赖模型的能力

**发布出的 APP 里没有 Node，也没有 Harness。** 所以插件的 host 端 TypeScript 不能
原样随包运行；能发布的是「插件背后真正干活的那一份」——平台自带、已经独立于 Harness
的原生程序。`iam-import` 的导入器与 `iam-render` 的无界面渲染器就属于这一种。

发布器把它们表达成**生成的工作流**：`functions/<id>/` 里放 `manifest.json` 与
`workflow.py`，发布时复制到 `workflows/<id>/`，写入 `name` 与 `source_sha256`，
和冻结能力走同一个 Ribbon、同一个参数对话框、同一个 `bridge.py workflow-run`。
原生端不需要任何改动，`publish.json` 的完整性回执同样覆盖它们。

| 功能 id | 来源插件 | 做什么 | 随包工具 |
|---|---|---|---|
| `import-document` | `@deepseek-ai/iam-import` | `.dwg/.dxf` → `.iamp`；`.dmb/.dmf/.dmg` → `.iamh/.iam/.iamp`，返回转换计数 | `IamImportTool`、`IaxDrawingImportTool` |
| `render-document` | `@deepseek-ai/iam-render` | `.iam/.iamh` → PNG，可给尺寸、视角与整幅取景 | `IamNativeHeadlessMining` |

生成的工作流自带 `source_sha256`，运行端按同一规则核对；程序被改过就拒绝运行。
导入的非零退出与「没有产物」都是拒绝，导入器写出的报告（`<out>.report`）解析后
随结果返回，读完即删——和 Import 插件一样，避免把上一次的计数当成本次的。

- `functions` 是选择的一部分：`workflows: []` 可以只发布功能（工作区里还没有任何
  流程也允许）。未知 id、缺少对应 exe、功能名与已选流程重名，都在写发布目录之前拒绝。
- 一个功能 = 一个目录 + 发布器里的一行目录项（`APP_FUNCTIONS`）。新增功能不改
  Ribbon、对话框或运行端。
- `mining-repository` 与 `algorithm-bridge` 不在这里：写门是 Harness 会话里的
  `.iaxd` 评审/提交流程（原生 APP 自己已经有编辑界面），算法执行的价值绑定在工作区
  算法目录与会话上下文上。它们需要的工作端并不在「一个便携文件夹」里。

## 来源（环境变量或 row 的 `config:`）

| 需要 | 默认 |
|---|---|
| 基础 APP 与 DLL | `IAM_NATIVE_DIR`，否则同级 IAX 的 `build/exe/<platform>` |
| 字体 / 图标资源 | `IAM_FONTS_DIR` / `ACAD`；`IAX_RESOURCE`，否则基础 APP 同目录的 `resource` |
| `bridge.py` | `IAM_BRIDGE_SCRIPT`，否则同级 `algorithm-bridge/python/bridge.py` |
| `iam_algorithms` / `iam` | `IAM_PYTHON_PACKAGE_DIR` / `IAM_MINING_PYTHON_DIR`，否则 `bridge.py` 旁的 `vendor/`，再否则 IAX 构建目录 |
| Python 运行时 | `IAX_APP_PYTHON_DIR` 或 `IAM_BRIDGE_PYTHON`（目录或其中一个解释器） |

打包后的 Desktop 已经在 `main.ts` 里设好这些变量，所以安装版里发布不需要额外配置。
`config:` 优先于环境变量；解释器必须是可移植目录，裸 `python` 名字会被拒绝。

## 命令行

```sh
dsh app publish --base mining --workspace <dir> --out <dir> [--workflows a,b] [--functions id,...] [--zip]
```

发布的对象是流程作者在会话里固化到 `<workspace>/.iax/workflows` 的能力：先由
`capability_freeze`（或 `iam_workflow_freeze`）固化，再由这条命令或工具打包。
`dsh` 从随安装的 IAM bundle（`@deepseek-ai/iam-mining-workspace`）解析发布器，
所以公共 `dsh` 包不新增私有依赖；安装里没有这个 bundle 时，命令明确报错而不是装不上。
`dsh app publish` 与工具共用 `host/publish.ts`，不存在第二份实现。

## 测试

```sh
node --test packages/iam/tests/app-publisher.test.mjs
```

测试把工具挂在假 `ctx` 上并调用：没有选择时的 `needs_selection` 与候选清单、拒绝
draft 与画不出对话框的 manifest、Ribbon 顺序与分组、输出布局、`force`、越界拒绝和
`bin/` 运行时布局都在这里；应用功能的随包工具、生成工作流的程序哈希、无流程工作区
与重名拒绝也在这里。功能的两个
Python 程序（产品命名与 PPM→PNG）用一个 `python -c` 自检覆盖，没有 Python 时跳过。
