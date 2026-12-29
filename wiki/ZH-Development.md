# 开发指南

[English](EN-Development.md)

搭建环境、检查项，以及每个改动都要走的流程。设计见[架构](ZH-Architecture.md)，
改动可能破坏的规则见[内部实现](ZH-Internals.md)。

## 搭建与检查

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm run test:unit
npm run test:integration
npm run build
```

用 `npm ci` 安装，由已提交的 `package-lock.json` 决定版本。`npm test` 会运行两个套件。

测试还需要 `PATH` 中有这些工具：

- Python 3.12 或更新版本，用于 wiki 和代码风格测试。命令是 `python3`，Windows 上是 `python`，
  也可以用 `PYTHON` 指定。中继本身不需要 Python。
- Git、Bash、`tar`、`jq` 和常用的 Unix 工具，用于发布测试。在 Windows 上，除 `jq` 外 Git Bash
  都自带。

单独运行一个测试文件时，要使用 npm 脚本所用的同一个预载。
它**在导入任何源码之前**给进程一个私有的主目录和临时目录，所以测试碰不到你的真实设置：

```sh
node --import ./scripts/test-bootstrap.mjs --import tsx --test tests/unit/wiki-docs.test.ts
```

按名称单独运行一个测试：

```sh
node --import ./scripts/test-bootstrap.mjs --import tsx --test --test-name-pattern="wiki/ is flat" tests/unit/wiki-docs.test.ts
```

逻辑用单元测试；只有当服务器或模拟上游本身是检查对象时，才用集成测试。任何测试都不得调用真实的
Copilot 或 GitHub。如何重定向主目录、如何读取日志等测试规则，见[内部实现](ZH-Internals.md)。

## 支持的运行时与 CI

`package.json` 要求 Node `>=26`。`.github/workflows/ci.yml` 在 **`ubuntu-latest`、`macos-latest` 和
`windows-latest`** 上分别运行 **Node 26**。三条腿都必须通过：安装、typecheck、单元测试、
集成测试、build。

## 流程：milestone → issue → PR → release

没有 issue 和 PR，任何东西都不能进 `main`。

1. **Milestone。** 标题与它要发布的 tag 完全一致，例如 `v1.2.0`。先建它。
2. **Issue。** 每个改动都有一个，挂在 milestone 上。标签：`bug`、`enhancement`、`documentation`、
   `question`。
3. **PR。** 从 `main` 切分支。在 commit body 里写 `Closes #N`，合并时会关闭 issue。把 PR 挂到
   milestone 上，并填写 `.github/pull_request_template.md`。使用 merge commit，并删除分支。
4. **Release。** 见[发布](#发布)。发布完成后关闭 milestone。

### 合并后必须清理

只有清理了不再活跃的分支和 worktree，或报告了保留的原因，PR 才算完成。

1. 确认 PR 已合并，并获取基础分支。检查 `git status --short`、`git worktree list --porcelain`
   和分支的祖先关系。名称或年龄不能证明工作已合并。
2. 检查每个 worktree 和锁属于哪个会话。绝不删除活跃的 worktree 或其他会话的锁。
3. 只在自己拥有的 checkout 中离开已合并的分支。先用普通的 `git worktree remove` 删除干净、不活跃的
   worktree，再用 `git branch -d` 删除其分支。
4. 如果已合并的远端分支还在，删除它，再运行 `git fetch --prune origin`。保留 `main` 和活跃分支。
5. 报告最终状态、剩下什么以及原因。只删除能重新生成的构建产物，绝不删除凭据、
   运行状态或其他会话的文件。

未提交的改动或独有的提交要原地保留。在约定好清理陈旧工作之前，先创建并检查私有归档。
绝不用强制删除绕过这些检查。

`git branch -d` 可能拒绝删除经 squash 或 rebase 合并的分支。只有在这种情况下，并且以下条件全部成立，
才允许使用 `git branch -D`：

- PR 已合并，且结果可从当前基础分支到达。
- 本地分支的 tip 与合并时记录的 PR head 完全一致。如果有多出的或重写的提交，就保留分支。
- 该 head 的全部改动都已进入。`git cherry -v main <branch>` 没有 `+` 行即可证明。多个提交 squash
  后仍可能显示 `+`，这时用完整的 PR diff 与 squash commit 比较。

删除之前，再检查一次本地和远端的 tip。如果它变了，或你无法验证，就保留。PR 已关闭不能证明已合并。

### Milestone 归属

**归属由提交祖先关系决定，不看关闭时间。** 运行 `git tag --contains <merge-sha>`，取最早的 tag。在
tag 之后几分钟关闭的 issue，属于**下一个** release。以 `wontfix` 或 `NOT_PLANNED` 关闭的条目不挂
milestone，因为它们没有发布任何东西。

## 使用 Copilot 云端 agent

不用本地机器，也能把一个 issue 变成 PR：

1. 在 issue 里写清楚想要的结果和检查方法，并挂到 milestone 上。任务要小：一个会话最多运行 59 分钟。
2. 把它指派给自己。`.github/workflows/assign-copilot.yml` 会把它转交给 Copilot，但只有所有者把 issue
   指派给自己时才会转交。别人提的 issue，先读完再指派。
3. Copilot 编写改动和测试，在 Linux 上运行检查，并从自己的 `copilot/` 分支开一个草稿 PR。有疑问时，它在
   这个 PR 里提问。它遵守的规则在 `CLAUDE.md` 里。
4. 先看 diff，尤其是 `.github/workflows/` 下的改动，再点 **Approve and run workflows** 让 CI 运行。
5. 回答问题或需要修改时，在 PR 里写一条以 `@copilot` 开头的评论。Copilot 看不到指派之后新增的 issue 评论。
6. 把 PR 挂到 milestone 上，标为可审查，三条 CI 腿都通过后再合并。Copilot 不能合并、打 tag 或发布。

如果 issue 的指派人里没有 Copilot，请在 Actions 页打开 **Hand issue to Copilot** 的运行记录。token 缺失、
过期，或 GitHub 没有指派 Copilot 时，它会失败。修好后重跑，或重新指派这个 issue。

`.github/workflows/copilot-setup-steps.yml` 在每个会话开始前安装 Linux CI 腿所用的工具。如果某一步失败，
Copilot 仍会启动，但缺少其余的工具。

### 一次性设置

1. `copilot-assign` environment 只允许 `main` 分支。这样，agent 在自己分支上改动的 workflow 就读不到
   token。
2. 创建一个只用于本仓库的 fine-grained personal access token：**Metadata** 只读，**Actions**、
   **Contents**、**Issues** 和 **Pull requests** 读写。
3. 把它存为该 environment 的 secret `COPILOT_ASSIGN_TOKEN`，不要存为仓库 secret。在过期前更换。
4. 在 Settings → Copilot → Cloud agent 中保持 **Require approval for workflow runs** 开启。关掉后，
   Copilot 改过的 workflow 会在你看到之前就运行。

## 发布

**推送 tag 无法撤销。** `.github/workflows/publish.yml` 在 `v[0-9]+.[0-9]+.[0-9]+*` tag 上启动，
并发布到 **npm** 和 **GitHub Packages**。没有 dry run，npm 也没有真正的撤回。

稳定版本是 `vX.Y.Z`，预发布是 `vX.Y.Z-rc.N`。在验证过的合并提交上创建一个带注释的 tag，
不加前缀或代号，也不在旁边再打第二个 tag。

```sh
gh pr checks <N>                          # 先确认所有腿都是绿的
gh pr merge <N> --merge --delete-branch
git checkout main && git pull --ff-only
npm version X.Y.Z --no-git-tag-version
git checkout -b release/vX.Y.Z && git commit -am "Release vX.Y.Z"   # 和其他变更一样走 release PR
gh pr checks <release-PR> && gh pr merge <release-PR> --merge --delete-branch
sha=$(gh pr view <release-PR> --json mergeCommit --jq .mergeCommit.oid)   # 下面每一步都用同一个 SHA
git fetch origin && git checkout --detach "$sha"
npm ci && npm run typecheck && npm test && npm run build   # 在即将打 tag 的那棵树上
gh run list --commit "$sha" --workflow CI   # main CI 必须在这个提交上通过
gh issue list --state open && gh pr list --state open   # 两者都必须为空
git tag -a vX.Y.Z -m "vX.Y.Z" "$sha" && git push origin vX.Y.Z   # ← 不可回头的点
```

- `npm version` 必须同时改动 `package.json` 和 `package-lock.json`。两者都要提交。
- 即使 PR 已通过，也要在打 tag 的树上跑完整关卡，因为它们不是同一棵树。
- 不留未关闭项。打 tag 之前，不能有未关闭的 issue 或 PR。
- 给你检查过的 SHA 打 tag，绝不用 `HEAD`，它可能被其他合并移动。

之后，确认每个发布 job 都已通过，再运行 `npm view copilot-relay version` 和
`gh release view vX.Y.Z`，然后关闭 milestone。

### Workflow 检查什么

| Job | 作用 |
| --- | --- |
| `provenance` | 拒绝不在 `main` 上，或自身没有绿色 `main` CI 运行的提交 |
| `validate` | 拒绝被移动的 tag，以及与两个 package 文件的版本不一致的 tag |
| `candidates` | 只安装和构建一次，打出 npm 与 GitHub Packages 两个 tarball 及 `SHA256SUMS`。两者只有包名不同 |
| `test` | 在三条腿上运行完整的源码检查，再对两个 tarball 运行 `scripts/package-smoke.mjs` |
| `publish-npm`、`publish-github` | 原样发布测试过的字节，禁用脚本 |
| `github-release` | 用 npm tarball 和 `SHA256SUMS` 创建或更新 GitHub Release。它没有发布说明，只有 wiki 链接 |

`scripts/package-smoke.mjs` 先核对校验和，然后在私有主目录中只运行打包后的代码，对接本地模拟服务。
它检查 help、版本、token 计数、两条模型路由，以及启动只测试第一个模型、客户端设置没有变化。
它无法访问 Copilot 或已安装的中继。

**重跑绝不替换已发布的内容。** 只有 `dist.integrity` 与候选一致的 registry 版本才会跳过；
其他情况都会停止 job。已有的 release 文件会逐字节比较，只补充缺少的文件。

**Release job 会盯住 tag。** 在开始时、每次写入之前和最后一次写入之后，它都把本地和远端的 tag
与已校验的提交比较。tag 被移动或无法读取时，job 失败。它从不删除 release，也无法撤销 registry 发布，
所以写入之后的失败需要人工处理。禁止移动 `v*` tag 的仓库规则可以堵上最后的空隙。

### 发布细节

- 预发布在两个 registry 上都使用 `next` dist-tag，并且是 GitHub 预发布。它绝不会成为 `latest`。
- npm 使用 Trusted Publishing，所以 workflow 需要 `id-token: write`，不需要 `NPM_TOKEN`。在 npm 上，
  可信发布者必须正好是仓库 `D0n9X1n/copilot-relay` 和 workflow `publish.yml`。
- GitHub Packages 使用 `GITHUB_TOKEN`，包名是 `@<owner>/copilot-relay`。
- 各发布 job 并行运行，所以要检查每一个。

## 文档

`wiki/` 是仓库中**唯一**的文档，也是 GitHub Wiki 标签页的来源。`.github/workflows/publish-wiki.yml`
从 `main` 用 `scripts/publish-wiki.py` 发布它：把 `README.md` 改名为 `Home.md`，并去掉链接中的
`.md`。在浏览器里做的修改，下次发布时会丢失。

- **扁平。** 只能有顶层 `.md` 页面。目录和符号链接会被拒绝。
- **链接保留 `.md`**，例如 `](ZH-Internals.md)`，这样在仓库中也能跳转。
- **不链接到其他页面的标题。** `](ZH-Internals.md#某节)` 会被拒绝。同页的 `#锚点` 没问题。
- **English 与中文一致。** 每个 `EN-` 页面都有结构和事实相同的 `ZH-` 页面，在同一个提交中修改。
- **侧边栏在每种语言中链接每个页面一次。** 新页面要加入 `wiki/_Sidebar.md` 的两个分组。
- **图使用 Mermaid**，每张图最多约十二个节点。

用户可见的路径、选项或命令发生变化时，要等 `wiki/` 也写明才算完成。

`tests/unit/wiki-docs.test.ts` 和 `tests/unit/wiki-sidebar.test.ts` 在单元测试中强制这些规则。“命令”
页面漏掉命令或选项时，它们也会失败。用 `python3 scripts/publish-wiki_tests.py` 检查发布脚本本身。
离线预览时，用 `publish-wiki.py build wiki <folder>` 构建到空目录，再对它运行 `verify`。

合并之后，检查 workflow 和线上标签页：

```sh
gh run list --workflow=publish-wiki.yml --limit 1
gh run view <run-id> --log

git clone https://github.com/D0n9X1n/copilot-relay.wiki.git /tmp/relay-wiki
ls /tmp/relay-wiki                       # Home.md 存在，目录扁平
python3 scripts/publish-wiki.py verify /tmp/relay-wiki
```

然后打开标签页，从 `Home` 点一遍两种语言的页面，并确认图能正常显示。离线检查证明不了这一点。

### README 截图

`npm run screenshot` 用固定的虚构目录和 `copilot-relay models` 的同一套代码生成
`.github/assets/models.svg`。它不读取凭据，也不联网。列表的样子改变时要重新运行。
图中的价格只是示例。

## 代码风格

代码要写给下一位读者。`tests/unit/code-style.test.ts` 对 `src/`、`tests/`、`scripts/`
下的每个脚本和根目录配置文件检查下列规则，失败时给出 `file:line`。它使用项目已有的 TypeScript
编译器，不需要安装 linter。

| 强制规则 | 最接近的 ESLint 规则 |
| --- | --- |
| 每个 `if`、`else`、`for`、`while`、`do` 的主体都是带花括号的块；只有 `else if` 例外 | `curly: "all"` |
| 非空的块以及 `switch`、类、接口、枚举的主体，其内容不与 `{` 或 `}` 同行 —— 不写 `if (x) { return }` | `@stylistic/brace-style: "1tbs"` |
| `else`、`catch`、`finally` 紧接在上一个块的 `}` 所在行 | `@stylistic/brace-style: "1tbs"` |
| 每行一条语句 —— 不写 `a(); b()` | `@stylistic/max-statements-per-line` |
| 跨多行的块语句（`if`、循环、`try`、`switch`、函数）之后空一行 | `@stylistic/padding-line-between-statements`（`multiline-block-like`） |
| 非空的块或主体中，`{` 之后、`}` 之前不留空行 | `@stylistic/padded-blocks: "never"` |
| 字符串和模板字面量之外，最多连续一个空行；Python 仍按 PEP 8 在顶层定义前后空两行 | `@stylistic/no-multiple-empty-lines`，`max: 1` |
| 三元表达式的分支中不再嵌套三元表达式 —— 改用 `if`/`else`、提前返回或查找表 | `no-nested-ternary` |
| 使用 `===` 和 `!==`；只有要同时匹配 `null` 和 `undefined` 时才写 `== null` | `eqeqeq`，`null: "ignore"` |
| 使用 `const` 或 `let`，每个声明只声明一个变量；循环头除外 | `no-var`、`one-var: "never"` |
| Python：不写单行复合语句（包括 `case` 子句），不用 `;` 分隔语句 | PEP 8（pycodestyle E701–E704） |
| `src` 中的每个导出都在另一个文件中出现 | 无（项目规则） |
| 注释和字符串（包括测试名）不引用 issue 或 PR | 无（项目规则） |

引用是指 `#N`、`name#N` 或 `owner/repo#N`；`issue`、`PR`、`pull request` 或 `GH` 后接编号，中间有
`#`、`:`、`-`、`no.` 或 `number` 也算；或指向 issue、pull request、merge request 页面的路径。
只读取注释和字符串。模板字面量和 f-string 整体读取，不含字段中的代码；f-string 从 Python 3.12
起才读取。其他链接、HTML 实体，以及占满整个字符串或跟在 CSS 颜色属性后的 3、4、6、8 位颜色，
都不算引用。序号不加 `#`。

花括号规则有意比 Google、Airbnb 和 Microsoft 的指南更严格。它遵循 ESLint `curly` 的默认值和 [CERT C
EXP19-C](https://wiki.sei.cmu.edu/confluence/display/c/EXP19-C.+Use+braces+for+the+body+of+an+if%2C+for%2C+or+while+statement)：
没有花括号时，加在单语句主体下的一行看似受条件控制，其实总会执行。Apple 的 `goto fail` TLS
漏洞就是[这种形状](https://www.imperialviolet.org/2014/02/22/applebug.html)。

测试查不出的部分由评审者检查：

- 用空行分隔函数中的各个逻辑步骤，而不只是块之后。
- 名字说明值是什么或做什么。布尔值读起来像判断。不用未经解释的缩写。改名绝不改变公开 API、配置键、
  错误码或协议字段。
- 注释说明代码如何工作以及原因：不变量、顺序或不明显的理由。不复述下一行。改正过时的注释，
  而不是再加一条。
- 代码说明它今天如何工作，不讲历史。历史属于提交、PR 和 issue。
- 优先提前返回，避免深层嵌套。
- 测试用空行分开准备、执行和断言。fixture 不掩盖被测行为。

纯格式提交要与改名和逻辑改动分开，评审者才能确认编译出的程序相同。

## 产品规则

- **配置优先。** 可能因人而异的行为就是一个配置键。新键要加入 `config.default.yaml`、README
  和两种语言的[配置说明](ZH-Configuration.md)。
- **已保存的值属于用户。** 改变默认值只影响新安装。不要加入迁移机制。
- **模型 ID 是 Copilot 的。** 对照线上的 `/models` 列表核实名称，例如用 `copilot-relay models`。
- **翻译 Claude 请求的路由测试**要自行设置 `claudeUpstreamApi: "chat-completions"`，因为默认值是
  `auto`。
- **日志绝不包含 token，显示的正文也会截短。** `error` 记录失败，`info` 加上单行摘要，`debug`
  加上耗时和捕获路径。只有捕获保存完整正文，且与日志分开。每条日志保持一行，文件名保留日期，
  见[内部实现](ZH-Internals.md)。

以下功能是有意不提供的，没有产品决策不要加入：公开的 `/v1/chat/completions` 或 `/v1/embeddings`、
`/usage` 路由、自动选择模型、限流、仅 Bun 可用的脚本，以及配置迁移。
