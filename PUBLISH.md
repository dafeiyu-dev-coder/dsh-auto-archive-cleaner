# 发布流程（dsh-auto-archive-cleaner）

> **当前版本：`2.18.4`。** 本文描述加固后的发布流程；发布新版本时请先提交并推送业务改动，再执行下方任一发布方式，不要同时走两条路。下面示例中的 `x.y.z` 请替换为本次要发布的严格稳定版本号。

## 版本递增规则（强制）

每次发布只能从当前版本**往前走一步**，不允许跳号、重复、回退或顺手跨大版本：

| 发布内容 | 允许的目标 | 例子 |
|---|---|---|
| Bug 修复、安全加固、仅维护性改动 | 当前 `x.y.z` → `x.y.(z+1)` | `2.18.4 → 2.18.5` |
| 新功能，进入下一个 minor | 当前 `x.y.z` → `x.(y+1).0` | `2.18.5 → 2.19.0` |
| 新 minor 发布后发现问题 | 在刚发布的版本上 patch +1 | `2.19.0 → 2.19.1` |
| 下一轮 minor | 在前一条基础上进入下一个 minor | `2.19.1 → 2.20.0` |

- 从 `2.18.4` 出发，只允许 `2.18.5`（patch）或 `2.19.0`（minor）；`2.18.6`、`2.20.0`、`2.19.1`、`2.18.4` 都会被拒绝。
- `scripts/release.cjs`、独立直发 `scripts/publish-direct.cjs`、registry 门禁以及 tag workflow 共用 `scripts/release-lib.cjs` 的同一判定。`release.cjs` 只接受合法目标，不会替你静默改写版本号。
- 预检失败发生在任何文件改动、提交、推送、上传之前。修复失败上传时，只要目标仍是 npm `latest` 的合法下一步，独立补发仍可用；已上传成功的版本不能再发。
- 不自动跨大版本；不要用普通发版脚本直接发布 `3.0.0` 之类的版本。

## 0. 发布前准备

- 需要 Node.js 20+、git、npm，以及能在本地解包校验的 `tar`（Windows 10+ 自带 bsdtar）。
- 本地发布需要环境变量 `NPM_TOKEN`（npm 发布令牌）；不要把它写进仓库或命令历史。PowerShell 示例：
  ```powershell
  $env:NPM_TOKEN = Read-Host -AsSecureString | ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }
  ```
- 发版提交必须基于 `main`。本地 `main` 可以领先 `origin/main`，但不得落后（分叉）或处于 feature 分支、detached HEAD；工作树与未跟踪文件必须干净。
- workflow 的 registry 门禁也使用同一“只能走一步”规则；跳号 tag 会在测试、发布之前失败。
- 发版脚本不会创建或推送 git tag。**本地发布成功后不要补 push `vx.y.z` tag**，否则 GitHub tag workflow 会再尝试一次并因版本已存在而失败；这是有意的防重复设计。

## 1. 本地发布（推荐，一次完成提交、推送和 npm 直发）

```powershell
cd "D:\插件\dsh-auto-archive-cleaner"
git switch main
git status
# 必须为空输出；未跟踪文件也要先提交或移走
node scripts/release.cjs x.y.z "chore: release x.y.z"
```

脚本行为：

1. 校验版本号（严格稳定版 `x.y.z`，且正好是当前 `package.json` 版本的下一补丁 `x.y.(z+1)` 或下一 minor `x.(y+1).0`）、当前分支为 `main`、工作树干净，并确认 `origin/main` 是当前 `HEAD` 的祖先（允许本地领先，拒绝分叉/缺失远端引用）。跳号、降级、相同版本、预发布版都会被拒绝，且零改动。
2. **在改动任何文件之前**实际运行全部门禁：
   - `npm test`（自动发现 `test/*.test.cjs`）
   - `npm run test:e2e`
   - `npm run check:client`
   任一失败则退出，不改写 `package.json`、不提交、不推送、不发布。
3. 只修改并只提交 `package.json`（版本号），结果记录 `bump: "patch" | "minor"`，提交信息为下方 message。
4. 仅推送 `main` 到 `origin`；推送前再次验证远端是祖先，推送后通过 `git ls-remote origin refs/heads/main` 确认远端 SHA 与发布提交完全一致。推送失败不发布，并保留已有的安全还原逻辑；此时可修复远端问题后手动推送发布提交，再执行独立发布命令。
5. 调用独立发布脚本；它会再次确认当前 `HEAD`、`main`、工作树干净及远端一致，**重新运行三组门禁**，然后从发布提交生成产物并直发 registry。

### 独立发布（仅用于发布提交已成功 push、但上次上传中断的情况）

```powershell
git switch main
git status
node scripts/publish-direct.cjs
```

独立运行同样先校验 `main` / 工作树干净 / `origin/main === HEAD`，再真实执行三组门禁、打包、核对，最后直发。它不会提交、push 或创建 tag。npm 上若已存在目标版本、目标版本不大于 `latest`、或不是 `latest` 的合法下一步（`latest` 的下一补丁或下一 minor），都会拒绝。

### 产物如何生成与校验

- `git archive` 只从**已确认的发布提交**读取 `package.json` 的 `files` 白名单（`package.json` 自身总是包含），**不复制工作树文件**。产物在系统临时目录生成并清理。
- 白名单支持字面文件或目录递归；拒绝绝对路径、`..`、glob、缺失项、符号链接/子模块等非常规条目，也拒绝 `.env*`、`*.pem`、`*.key`、`id_rsa*` 及其他凭据文件名——即使它们已被 git 追踪或位于递归目录中。
- 任何在白名单中的文件若被 `.gitignore` 忽略，或目标路径设置了 `export-ignore` / `export-subst`，发布直接失败。
- 生成 tgz 后用 `tar -tzf` 实际列出成员，要求与提交清单逐项**完全一致**（不多、不少、不重复）。
- 上传前 `GET https://registry.npmjs.org/<name>`：目标版本已存在、无稳定 `latest`、目标不大于 `latest`、或目标跳过版本（不是 `latest` 的下一补丁 / 下一 minor）均拒绝，且不会发出 PUT；请求体 `versions` 仅来自提交中的 manifest，`dist-tags` 保留现有其他标签并把 `latest` 指向目标版本；不执行 `npm` 生命周期脚本。
- 只有 registry 返回成功 HTTP 状态才报告 `published`；401/403/409/5xx 都按失败退出。日志与错误会脱敏 `NPM_TOKEN`、`npm_*` 长 token、Bearer 值和常见凭据字段。
- 本地发布不做 OIDC provenance 签名；需要 npm provenance 时改走下方 tag workflow。

## 2. GitHub Actions tag workflow（可选、与本地发布互斥）

`.github/workflows/publish.yml` 由 `v<version>` tag 触发，使用 `NPM_TOKEN` secret 执行 `npm publish --access public`。它与本地发布的关系：

- 本地 `release.cjs` **不推送 tag**，因此不会触发该 workflow。
- workflow 先校验 tag 与 `package.json` 版本一致、tag 提交已在 `main` 历史中，并先查询 npm 确认该版本尚不存在，再跑门禁和 `npm publish`。若本地已发布，它会在发布步骤前拒绝。
- 同一时刻只能选择一种发布方式；registry 对同版本不可覆盖，竞态下后到者也会被拒绝，不会产生两个包版本。请勿为了让 CI 重发而补 tag。

启用该路线时，在 GitHub 仓库 Settings → Secrets and variables → Actions 设置 `NPM_TOKEN`，然后在已推送的发布提交上打 tag：

```powershell
git switch main
git pull --ff-only
git tag vx.y.z <发布提交SHA>
git push origin vx.y.z
```

workflow 的 `actions/checkout` 与 `actions/setup-node` 固定在已核验的 commit SHA；权限仅为 job 级 `contents: read`。

## 3. 提交到插件市场索引

市场数据来自 `https://github.com/awesome-dsh-plugin/awesome-dsh-plugin`：

1. Fork 该仓库。
2. 按其目录结构新增条目（参考已有 json/markdown）：`name: dsh-auto-archive-cleaner`、`npm: dsh-auto-archive-cleaner`、`category: session`、中英文 description、github 仓库地址、install 示例 `dsh plugin --profile <profile> add dsh-auto-archive-cleaner`。
3. 提 PR 等审核；合并后刷新索引即可搜到。

## 4. 发布前自检

- [ ] `package.json` 的 version 是当前已发布版本的合法下一步（当前已发布 **2.18.4**：下一步只能是 **2.18.5** patch 或 **2.19.0** minor）；只在确定发布时由发布脚本修改。
- [ ] 本次 README / docs 的版本说明与实际包版本一致。
- [ ] 当前在 `main`，工作树干净；`origin/main` 是本地 `HEAD` 的祖先（可领先，不可分叉）。
- [ ] `npm test`、`npm run test:e2e`、`npm run check:client` 全部通过。
- [ ] `NPM_TOKEN` 已安全设置且未落盘；npm 上不存在目标版本，目标版本是现有 `latest` 的下一补丁或下一 minor（如 `2.18.4 → 2.18.5 / 2.19.0`）。
- [ ] 选本地发布就地确认 `published`；选 tag workflow 则不要同时本地发布。
