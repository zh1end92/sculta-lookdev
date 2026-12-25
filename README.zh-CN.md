# sculta-lookdev

[English](README.md) | **简体中文**

面向 **[Sculta](https://github.com/wrong-nebula/sculta)**（`0.5.0` 与 `0.4.x` `.glb` 模型）的写实 PBR 材质预览、米制盒式/曲面 UV 投影、棚拍无影棚打光与 WebGPU 物理光追渲染工具（内置 Intel OIDN 神经网络降噪）。

## 为什么做 `sculta-lookdev`（以及它和 Sculta `0.5.0` 的分工）

[Sculta](https://github.com/wrong-nebula/sculta) `0.5.0` 能在毫秒级生成严谨、闭合的参数化实体 `.glb` 网格，并自带用于快速检查几何结构的软件光栅化预览；同时支持 `box_uv()`、`vcolor()`、内嵌 `baseColorTexture` / `emissiveTexture`、glTF `camera()`、`KHR_lights_punctual` 的 `light()` / `sun()` 以及 `inst()` 实例化。

`sculta-lookdev` **不替代 Sculta 的建模内核，也不打算变成第二个 Blender**，只专注做好**建模之后的写实光影与材质预览环节**：

1. **完整承接 Sculta `0.5.0` 导出契约**：读取并保留 Sculta 命名的材质、`box_uv()` / `unwrap()` 贴图坐标、内嵌贴图、`COLOR_0` 顶点色、`KHR_materials_transmission` / `ior` / `alphaMode`、`camera()` 相机节点、`KHR_lights_punctual` `sun()` / `light()` 光源（不会和环境太阳重复叠加）、共享网格 `inst()` 节点及 `EXT_mesh_gpu_instancing`。未写 `mat(...)` 的裸零件依然按原生外观渲染，并统一给出 `WARN_UNASSIGNED_PART` 提示。
2. **面向 AI 的 1～2 步极速预览闭环**：直接传入 `.glb` 配合 `--quality fast`（`800×600 @ 8 spp + OIDN`，缺缓存自动拉取）即可一步出图；支持通过 `--mat 名称=预设`、`--env <环境>` 和 `--backdrop none|plane|cyclorama` 显式切换材质、棚拍光影与无影棚背景；全部 7 个命令均支持统一 `--json` 返回结构（含 `serve --json`）、固定 `ERR_*` / `WARN_*` 错误与告警码，并随仓库附带 AI 调用指南 [`SKILL.md`](SKILL.md)。
3. **28 个精选材质预设 + 零下载棚拍柔光与无影棚**：既可用内置程序化 PBR 贴图（含大理石、荔枝纹皮革、经纬布料与微拉丝金属）、解析天空及零下载 360° 摄影棚柔光箱（`studio_softbox`、`studio_dark`），也可一键切换到经过文件头与 SHA-256 双重校验的 [Poly Haven](https://polyhaven.com/) CC0 贴图与摄影棚 HDRI（`photo_studio`、`photo_studio_dramatic`）；原生支持织物绒面 `sheen`、拉丝金属各向异性 `anisotropy`、有色厚玻璃体积吸收、无接缝柱面/球面 UV 与自适应 `cyclorama` 无影棚。
4. **单一缓存规则与清晰三层结构**：统一缓存根目录（`cache/oidn/` 与 `cache/polyhaven/<kind>/<id>/<res>/`）、统一全局默认清晰度（`1k`，可通过 `--res 2k` 或配方 `resolution` 覆盖）、单一锁定 SHA-256 的 Intel OIDN 降噪权重（`rt_hdr_alb_nrm.tza`），以及严格分层的三层目录结构（`lib/core/`、`lib/engine/`、`lib/runtime/`）。

## 相对 `0.1.0` 的破坏性变更

`v1.0.0` 是一次面向“稳定预览与 AI 易用性”的架构收口，刻意从核心中移除了以下 3 项原型阶段功能：

1. **移除手写 stdio MCP 服务（`bin/mcp.mjs`）**：改为统一 CLI `--json` 契约 + [`SKILL.md`](SKILL.md)；计划在 `v1.2` 基于官方 `@modelcontextprotocol/sdk` 以独立薄适配层回归。
2. **移除静态 HTML 打包器（`lib/builder.mjs`）**：旧实现重复复制了一整份 `studio/index.html`；作为可选扩展留待后续按需以单向复用单一页面模板的方式提供。
3. **移除按材质名启发式猜预设（`lib/material-presets.mjs`）**：改为显式预设表（`presets` / `--mat 名称=预设`），彻底杜绝静默配错材质的问题。

完整变更记录见 [`CHANGELOG.md`](CHANGELOG.md)。

## 运行环境要求

- Node.js `>= 20`
- 如需执行 GPU 渲染（`render` / `serve` / `test:gpu`）：本机安装支持 WebGPU 的 Chrome 或 Edge（可通过环境变量 `SCULTA_BROWSER` 指定浏览器路径）

## 快速上手（全新克隆）

在克隆后的 `sculta-lookdev` 目录内执行（仓库内置 3 个 Sculta 示例模型：由 Sculta `0.5.0` 编译的 `dist/showcase050.glb`、以及 `dist/nobita.glb` 和 `dist/stage.glb`）：

```bash
# 1. 安装依赖
npm install --legacy-peer-deps

# 2. 运行确定性单元测试与契约测试（无需显卡与网络，0 跳过）
npm test

# 3. 快速检查 Sculta 0.5.0 模型信息（约 10ms，无需显卡）：材质、UV、顶点色、相机、灯光
node bin/cli.mjs inspect dist/showcase050.glb --json

# 4. 查看全部显式材质预设、环境预设与画质档位
node bin/cli.mjs presets

# 5. 直接对 Sculta .glb 一步出快速预览图（首次自动下载 OIDN 权重，自动沿用模型自带相机与太阳）
node bin/cli.mjs render dist/showcase050.glb --quality fast --out dist/showcase_preview.png --json

# 6. 直接对 Sculta .glb 一步出棚拍预览图（零外部贴图下载：柔光箱 + 无影棚 + 胡桃木/镀铬/丝绒/有色玻璃）
node bin/cli.mjs render dist/showcase050.glb \
  --mat pedestal=walnut,gear_body=chrome,accent_ring=copper,gradient_orb=velvet,glass_dome=tinted_glass \
  --env studio_softbox --backdrop cyclorama --quality fast --out dist/showcase_studio.png

# 6b. 或直接渲染内置的零下载棚拍示例配方（含大理石、阳极氧化铝与柱面/球面曲面贴图）
node bin/cli.mjs render recipes/showcase050.studio.json --quality standard --out dist/showcase_softbox.png

# 7. 生成并校验极简起步配方
node bin/cli.mjs init dist/stage.glb --mat gear=brushed_steel --out recipes/stage.draft.json
node bin/cli.mjs validate recipes/stage.draft.json

# 8. 预下载并校验大雄家所需的 1K Poly Haven 贴图、HDRI 天光与 OIDN 权重
node bin/cli.mjs fetch recipes/nobita.lookdev.json
node bin/cli.mjs validate recipes/nobita.lookdev.json --offline

# 9. 完全离线渲染大雄家写实图（如需全高清特写可加 --res 2k --quality high --timeout 420）
node bin/cli.mjs render recipes/nobita.lookdev.json --camera hero --env afternoon --offline --out dist/nobita_photo.png

# 10. 启动交互式 WebGPU 摄影棚（同时支持 .glb 与 .json 配方；支持 --json 和 --no-denoise）
node bin/cli.mjs serve dist/showcase050.glb --port 8788

# 11. 运行 6/6 真实显卡端到端冒烟测试（需要 WebGPU 浏览器及第 8 步预热好的 1K 缓存）
npm run test:gpu
```

### 重编译仓库内置的 Sculta `0.5.0` 示例模型

`dist/showcase050.glb` 由 [`examples/showcase050.sculta`](examples/showcase050.sculta) 编译而来。若需字节级一致复现，**必须加上 `--scene`**（不加 `--scene` 时 Sculta 只会导出裸几何体，不会导出命名材质、相机与灯光）：

```bash
npx -y sculta-3d@0.5.0 eval --strict --scene --out dist/showcase050.glb examples/showcase050.sculta
```

> **在其他项目目录里使用**：直接渲染 `.glb` 时，工作区根目录会自动定位到当前目录（或模型所在目录）；若配方里的 `model` 路径相对于另一个目录，传入 `--root <目录>` 即可。

## 项目架构

```text
bin/cli.mjs                  # 薄命令行入口 + 统一 --json 返回包装与参数白名单校验
lib/
├── core/                    # 领域逻辑、配方校验与带校验缓存拉取（无 HTTP 服务、无子进程、无浏览器依赖）
│   ├── constants.mjs        # Node 与浏览器共享的零依赖纯常量（UV 模式、背景样式、材质字段白名单）
│   ├── errors.mjs           # LookdevError 与固定 ERR_* / WARN_* 编码表
│   ├── sculta-glb.mjs       # Sculta 0.5.0 GLB 契约解析器（材质、UV、顶点色、相机、灯光、实例）
│   ├── presets.mjs          # 28 个显式材质预设、10 个环境预设（含棚拍柔光箱）、画质档位
│   ├── recipe.mjs           # 配方展开、--mat/--backdrop 解析、材质覆盖分析与全字段严格校验
│   ├── cache.mjs            # 单一缓存目录、单一默认清晰度（1k）与单一 OIDN 策略
│   ├── polyhaven.mjs        # Poly Haven CC0 拉取 + 文件头魔数与 SHA-256 校验
│   ├── oidn.mjs             # 锁定 SHA-256 的 Intel OIDN 权重拉取与校验
│   └── hash.mjs             # SHA-256 工具函数
├── engine/                  # 纯浏览器端 WebGPU 渲染引擎（零 node:* 依赖）
│   ├── studio-engine.mjs    # ScultaLookdevStudio（WebGPU 光追 + OIDN + 无影棚曲面背景 + Sculta 0.5.0 场景）
│   ├── box-uv.mjs           # 米制世界坐标 UV 投影（auto | box | cylindrical | spherical | keep）
│   ├── procedural-materials.mjs # 纯数学无缝 PBR 贴图（含大理石、皮革、编织布料、拉丝金属等）
│   ├── procedural-sky.mjs   # 纯数学 16-bit HDR 物理天空与摄影棚柔光箱环境
│   └── progress-ui.mjs
└── runtime/                 # 本地执行层（HTTP 服务、无头浏览器进程管理、工作流编排）
    ├── workspace-paths.mjs  # 工作区目录隔离与跨盘符安全路径映射
    ├── server.mjs           # 本地摄影棚静态服务 + 内存 /__session 会话接口 + 提升依赖解析
    ├── browser.mjs          # Chrome/Edge 探测、隔离临时配置目录、超时控制与等待进程树退出清理
    └── workflows.mjs        # 全部 7 条 CLI 命令的高层编排
studio/index.html            # 交互与无头共用的单一 WebGPU 摄影棚页面
SKILL.md                     # 面向 AI Agent 的精简调用指南
```

## 已知限制

- **Sculta 原生玻璃与体积玻璃预设的区别**：Sculta `0.5.0` 导出 `KHR_materials_transmission` 和 `ior` 时不包含 `KHR_materials_volume`（厚度），所以未覆盖的原生透明件会按 glTF 规范以薄壳方式渲染（且 `transmission < 1.0` 时剩余比例会叠加漫反射底色，观感偏淡蓝/轻雾）。需要清澈的实体折射玻璃时，可通过 `--mat <材质名>=glass` 覆盖（`transmission=0.98`、`thickness=0.12`、`ior=1.52`、`roughness=0.02`）。
- **GPU 回归在本地执行，不在托管 CI 中运行**：`.github/workflows/ci.yml` 在无显卡的 Ubuntu/Windows × Node 20/22/24 环境下运行全部 13 项单元与命令行测试（`npm test`）及基础命令冒烟；真实显卡回归（`npm run test:gpu`，6/6 用例含体积玻璃、内嵌 PNG 贴图 + `EXT_mesh_gpu_instancing` 像素校验、OIDN 降噪回退、离线 1K 大雄家渲染，以及 `showcase050.studio.json` 棚拍柔光+无影棚+曲面贴图渲染）需在有 WebGPU 的桌面机上执行。
- **高分辨率或集成显卡渲染超时**：默认单次渲染超时为 `180s`；在集成显卡上跑 `--quality high`（`1920×1080 @ 64 spp`）或批量出图时，建议显式传入 `--timeout 420`（或更高）。
- **缓存目录位置**：下载的 OIDN 权重与 Poly Haven 素材默认存放在 `<包目录>/cache/`（项目内安装时位于 `node_modules/sculta-lookdev/cache/`）。`v1.0.0` 暂不支持只读全局安装目录，计划在 `v1.0.1` 增加 `SCULTA_CACHE_DIR` 环境变量覆盖。
- **配方环境字段互斥**：配方中只能二选一使用简写 `"environment": "<预设>"` **或** 多环境映射 `"environments": { ... }`，同时声明会报 `ERR_INVALID_RECIPE`。
- **未在 `test:gpu` 中真机演练的范围**：`--res 4k` 下载与 Sculta `0.4.x` 旧格式目前由单元测试与契约测试覆盖，未放入 `test:gpu`。

## 边界与后续规划（`v1.2+`）

**坚持“专注预览”的边界**（遇到不符合契约的输入直接返回结构化 `ERR_*` 错误码，不做脆弱特例）：
- 仅接收 Sculta 导出的标准未压缩二进制 glTF 2.0（`TRIANGLES`，mode 4）；直接拒绝 Draco/meshopt 压缩、稀疏 accessor 以及未命名的已绑定材质（`ERR_UNNAMED_MATERIAL`）。
- 不做按材质名猜预设，一律通过 `presets` 中的显式预设 ID 绑定。
- 专注把 Sculta 模型的写实预览做好，不做面向外部渲染软件的材质格式转换导出。

**后续分期规划**：
- **`v1.2` 官方 SDK 薄壳 MCP 服务与多视角 / 转台批量出图**：基于官方 `@modelcontextprotocol/sdk` 单向封装 `lib/runtime/workflows.mjs` 提供独立 MCP 服务，并新增同窗口多视角 / 转台连拍（支持 4 视角拼图），完善 AI 全方位验收闭环。
- **后续按需规划**：本地热更新实时预览（`serve --watch`），以及单向复用唯一 `studio/index.html` 的静态网页展厅打包扩展。

## 许可与致谢

- 本项目代码：MIT License
- 可选在线贴图与 HDRI：CC0，来自 [Poly Haven](https://polyhaven.com/)（"Powered by Poly Haven"）
- 神经网络降噪权重：Intel Open Image Denoise，托管于 [`pmndrs/denoiser-weights`](https://github.com/pmndrs/denoiser-weights)
