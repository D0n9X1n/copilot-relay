# 云端 agent

[English](EN-Cloud-Agent.md)

在 GitHub 上把一个 issue 指派给自己，GitHub Copilot 云端 agent 就会编写改动、测试并开一个 PR，全程不需要
本地机器。本页说明如何开始一个任务、如何启用这个流程，以及它停下来时怎么办。

```mermaid
flowchart LR
    issue["你把 issue 指派给自己"] --> handover["assign-copilot.yml 转交"]
    handover --> setup["copilot-setup-steps.yml 安装工具"]
    setup --> agent["Copilot 编写并测试改动"]
    agent --> pr["草稿 PR"]
    pr --> review["你审查、运行 CI 并合并"]
```

| 部分 | 作用 |
| --- | --- |
| `.github/workflows/assign-copilot.yml` | 把 issue 转交给 Copilot，只在所有者把 issue 指派给自己时运行 |
| `.github/workflows/copilot-setup-steps.yml` | 在每个会话开始前安装 Linux CI 腿所用的工具 |
| Environment `copilot-assign` | 保存 token，只允许 `main` 分支使用 |
| Secret `COPILOT_ASSIGN_TOKEN` | 让 workflow 以你的名义指派 Copilot |
| `CLAUDE.md` 的 "Cloud agent" 一节 | Copilot 在本仓库遵守的规则 |

## 开始一个任务

下面的操作都可以在 github.com 或 GitHub 手机 App 上完成。这个流程要先[启用](#启用)一次。

### 从自己的想法开始

1. 新建一个 [issue](https://github.com/D0n9X1n/copilot-relay/issues/new/choose)。写清楚想要什么，以及怎么
   检查它有效。任务要小：一个会话最多运行 59 分钟。
2. 把它挂到 milestone 上，并加一个标签。
3. 在 **Assignees** 里选择自己。这一步会启动流程，在创建 issue 时就选也可以。

好的 issue 简短，而且可以检查：

```text
想要：没有日志文件时，`copilot-relay logs` 给出清楚的提示。
检查：在空的主目录里运行它。它输出提示，退出码为 1。
加一个测试。更新两个 Commands 页面。
```

### 从别人的 issue 开始

不管 issue 是谁写的，只有**你**把它指派给**自己**才会启动。如果是别人指派给你，运行会在读到 token 之前就被跳过，
所以不会用掉你的 Copilot 额度。Workflow 会同时检查被指派的人和执行指派的人。

1. **全部读完。** Copilot 会照着 issue 的内容做。留意与问题无关的链接、命令或要求。
2. **做决定。** 缺少信息，就在评论里问并等待回复。不想做，就关闭 issue。内容不清楚或你不信任它，就自己写一个
   issue，并链接到这一个。
3. **指派之前，在评论里补充 Copilot 需要的信息：** 想要的结果、限制和检查方法。它看不到之后新增的 issue 评论。
4. 把 issue 挂到 milestone 上，然后在 **Assignees** 里选择自己。

### 指派之后

1. 一分钟内，指派人里会多出 **Copilot**，并出现一个草稿 PR。Copilot 在自己的 `copilot/` 分支上工作，有疑问时在
   PR 里提问。
2. 它完成后，先看 diff，尤其是 `.github/workflows/` 下的改动。然后点 **Approve and run workflows** 让 CI
   运行。
3. 要回答问题或要求修改，在 PR 里写一条以 `@copilot` 开头的评论。
4. 把 PR 挂到 milestone 上，标为可审查，三条 CI 腿都通过后合并。Copilot 不能合并、打 tag 或发布。

你也可以在 **Assignees** 里直接选择 **Copilot**。它做同样的工作，而且不需要 token。

## 启用

只需做一次。你需要仓库的 admin 权限、付费的 Copilot 套餐和 [GitHub CLI](https://cli.github.com)。

### 1. 确认 Copilot 能接 issue

```sh
gh api graphql -f query='{repository(owner:"D0n9X1n",name:"copilot-relay"){suggestedActors(capabilities:[CAN_BE_ASSIGNED],first:20){nodes{login}}}}' --jq '.data.repository.suggestedActors.nodes[].login'
```

列表里必须有 `copilot-swe-agent`。如果没有，请在 GitHub 设置里为你的账号和本仓库开启 Copilot 云端 agent。

### 2. 创建 environment

下面的命令创建 `copilot-assign`，并只允许 `main` 使用它。这样，agent 在自己分支上改动的 workflow 就读不到
token。

```sh
gh api -X PUT repos/D0n9X1n/copilot-relay/environments/copilot-assign --input - <<'JSON'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
JSON
gh api -X POST repos/D0n9X1n/copilot-relay/environments/copilot-assign/deployment-branch-policies \
  -f name=main -f type=branch
```

### 3. 创建 token

Copilot 只接受用户 token 派来的任务，所以 workflow 自带的 `GITHUB_TOKEN` 不行。请创建一个
[fine-grained personal access token](https://github.com/settings/personal-access-tokens/new)：

- **Repository access：** 只选 `copilot-relay`。
- **Permissions：** **Metadata** 只读；**Actions**、**Contents**、**Issues** 和 **Pull requests** 读写。

GitHub CLI 的登录 token 也能用，但它能访问你账号下的所有仓库。优先使用 fine-grained token。

### 4. 保存 token

运行下面的命令，出现提示时粘贴 token。要存在 environment 里，绝不要存为仓库 secret，否则任何分支上的
workflow 都能读到它。

```sh
gh secret set COPILOT_ASSIGN_TOKEN --env copilot-assign -R D0n9X1n/copilot-relay
```

token 过期前，再运行一次同样的命令来更换。

### 5. 保留 workflow 运行的批准

在 **Settings → Copilot → Cloud agent** 中保持 **Require approval for workflow runs** 开启。关掉后，Copilot
改过的 workflow 会在你看到之前就运行。

### 6. 试一次

把一个小 issue 指派给自己，然后查看运行结果：

```sh
gh run list --workflow assign-copilot.yml --limit 3
```

必须有一次运行成功，并且 issue 的指派人里除了你还有 **Copilot**。另有一次被跳过的运行是正常的：它来自
Copilot 自己被指派的事件。

## 停下来时

| 现象 | 处理方法 |
| --- | --- |
| **Hand issue to Copilot** 运行被跳过，而且没有指派 Copilot | 是别人把 issue 指派给你的。如果你想做它，取消指派，再自己指派给自己 |
| 运行失败，并提示需要 `GH_TOKEN` | 缺少 secret。做第 4 步 |
| 运行失败，显示 HTTP 401 或 403 | token 过期或缺少权限。做第 3、4 步 |
| 运行失败，显示 "GitHub did not assign Copilot" | 做第 1 步，并确认 Copilot 套餐还有额度 |
| 会话里缺少某个工具 | 查看 **Copilot setup steps** 的运行。某一步失败时，Copilot 仍会启动，但缺少其余的工具 |
| PR 上的 CI 没有运行 | 在 PR 上点 **Approve and run workflows** |

修好后，取消对自己的指派，再重新指派。要关闭这个流程，请在 Actions 页停用 **Hand issue to Copilot**
workflow，并删除这个 secret。

其他开发规则见[开发指南](ZH-Development.md)。
