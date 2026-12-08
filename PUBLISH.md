# 发布清单（dsh-auto-archive-cleaner）

本地目录：`D:\插件\dsh-auto-archive-cleaner`

## 1. 在 GitHub 建仓

网页 github.com → New repository：

- 名称：`dsh-auto-archive-cleaner`
- 可见性：Public
- 不要勾 README / .gitignore / license（本地已经准备好）

## 2. 本地仓库初始化并推送

装好 Git 后，在 PowerShell 里执行（把 `<你的用户名>` 换成 GitHub 用户名）：

```powershell
cd "D:\插件\dsh-auto-archive-cleaner"
git init
git add -A
git commit -m "feat: auto archive cleaner 0.2.0"
git branch -M main
git remote add origin https://github.com/<你的用户名>/dsh-auto-archive-cleaner.git
git push -u origin main
```

首次 push 会要求登录，按提示在浏览器里授权即可。

## 3. 发布到 npm

两条路，选一条：

### A. 本地发布（装了 Node 的情况）

```powershell
npm login
npm publish --access public
```

### B. GitHub Actions 自动发布（推荐，本地不用装 Node）

1. npm 网站 → Access Tokens → Generate New Token（Classic，Automation 类型）
2. GitHub 仓库 → Settings → Secrets and variables → Actions → New repository secret
   名称 `NPM_TOKEN`，值粘贴刚才的 token
3. 本地打标签推送：

```powershell
git tag v0.2.0
git push origin v0.2.0
```

`.github/workflows/publish.yml` 会在打 tag 时自动 `npm publish`。

## 4. 提交到插件市场索引

市场数据来自 `https://github.com/awesome-dsh-plugin/awesome-dsh-plugin`：

1. Fork 该仓库
2. 按它的目录结构新增条目（参考已有插件条目的 json/markdown 格式），一般需要：
   - name: `dsh-auto-archive-cleaner`
   - npm: `dsh-auto-archive-cleaner`
   - category: `session`
   - description（中英）
   - github: 仓库地址
   - install: `dsh plugin --profile <profile> add dsh-auto-archive-cleaner`
3. 提 PR，等审核合并；合并后市场（dshmarket）刷新索引即可搜到

## 5. 发布前自检

- [ ] `package.json` 里 version 与 git tag 一致（当前 0.2.0）
- [ ] `npm pack` 产物包含 index.js / cordis.patch.yml / README / LICENSE / icon.svg / docs/DETAIL.md
- [ ] README 顶部写清「删除不可恢复」
- [ ] repository 字段填上真实仓库地址
