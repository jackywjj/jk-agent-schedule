# jk-agent-schedule

用自然语言给 **Codex、WorkBuddy 和 DeepSeek Harness** 设置本地定时任务。说清楚想做什么、什么时候做，Skill 会帮你补齐执行范围和验收条件，按任务难度推荐模型，再通过桌面客户端创建和核对任务。

> 每天早上 9 点查昨天的两份日报齐不齐，下午 5 点分析最近一周的异常。巡检尽量省额度，分析要给出依据。先给我看方案，别启用。

这句话可以拆成两项任务。时间都按上海时区计算。

| 任务 | 执行范围与交付结果 | Codex | WorkBuddy | DeepSeek Harness |
| --- | --- | --- | --- | --- |
| 09:00 日报巡检 | 只查文件是否存在、是否为空，列出缺项 | `medium` | 快速，优先核实可用的免费模型 | Flash 类 + `low` |
| 17:00 异常归因 | 对比前后两周的日汇总，列出异常、证据和反例 | `high` | 极致 | Pro 类 + `high` |

上表是选模建议。每项任务选一个客户端执行即可。不同客户端能保存的字段有差异，见下表。

## 主要功能

- **把描述补成执行指令**。用当前会话的模型梳理允许读取的目录、时间范围、输出格式，以及数据缺失时该怎么处理。保留自定义名称和明确指定的原文。
- **逐项匹配模型**。同一批任务可以使用不同模型和推理强度。区分“免费优先”和“仅限免费”，无法保证零费用时不启用仅限免费的任务。
- **创建前查重，保存后核对**。核对项目、时间、提示词、权限和状态。已有任务完全匹配时复用，出现冲突先列出差异。
- **管理已有任务**。按范围暂停或恢复。Codex 还可按编号同步暂停任务的时间和提示词，并根据已有运行记录检查漏跑、重复和失败。

## 三个客户端的区别

| 客户端 | 创建与启用 | 模型设置 |
| --- | --- | --- |
| **Codex** | 按本地项目创建，默认暂停。当前脚本支持每日固定时刻或固定间隔 | 可逐项保存并核对模型和推理强度 |
| **WorkBuddy** | 对话工具可以创建暂停项。实测本地表单保存即启用 | 表单可选择模式或具体模型。实测对话工具无法核验模型、权限和推送 |
| **DeepSeek Harness** | 支持单次和每日任务。实测创建即启用，可在创建后暂停 | 可推荐模型和推理强度。实测定时工具没有逐任务锁定这两个字段的选项 |

> [!WARNING]
> WorkBuddy 实测中，建议为“快速、默认权限”的任务通过对话创建后，编辑页显示“均衡、允许完全访问”。启用前请核对编辑页。若无法满足指定权限、模型或推送限制，Skill 会保留草案。只有暂停注册授权时，不使用保存即启用的入口。

这些结果来自 macOS 上的配置测试，涵盖创建、回读、暂停和清理。测试没有等待触发，无法据此确认实际运行时的模型、扣费或准点率。详见[测试版本和逐项记录](docs/多平台定时任务升级规划.md)。

## 安装

以下步骤已在 macOS 验证。需要 Python 3.9+ 和系统时区数据。推荐 **Python 3.11+**，便于 Codex 在桌面端只返回任务卡片时核对本机配置。运行脚本只使用 Python 标准库，无需安装额外 Python 包。

### 1. 获取项目

```sh
git clone https://github.com/jackywjj/jk-agent-schedule.git
cd jk-agent-schedule
```

也可以[下载 ZIP](https://github.com/jackywjj/jk-agent-schedule/archive/refs/heads/main.zip)，解压后在包含 `SKILL.md` 的目录打开终端。安装前可按[脚本校验说明](references/desktop.md#适配器校验)核对脚本。

### 2. 选择要安装的客户端

**让 Agent 帮你安装**。在下载好的项目目录中打开桌面 Agent，把下面这段话发给它。安装到其他客户端时，修改第一句中的客户端名称。

```text
请把当前目录的 jk-agent-schedule 安装到 Codex 的用户技能目录。
按本仓库 README 的路径和文件清单，仅复制 8 个运行文件，保持目录结构。
遇到同名目录先停下，不覆盖。安装后核对文件，不创建或启用任何任务。
```

**自己安装**。在项目根目录执行下面的命令。最后三行分别对应三个客户端，只保留需要的行即可。已有同名目录时会跳过。

```sh
install_jk_agent_schedule() {
  local dest="$1/jk-agent-schedule"
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    echo "已存在，跳过 $dest"
    return
  fi
  mkdir -p "$1" && mkdir "$dest" &&
  mkdir "$dest/agents" "$dest/references" "$dest/scripts" &&
  cp SKILL.md "$dest/" &&
  cp agents/openai.yaml "$dest/agents/" &&
  cp references/desktop.md references/desktop-agents.md references/planning.md "$dest/references/" &&
  cp scripts/agent_plan.py scripts/schedule.py scripts/desktop.js "$dest/scripts/" &&
  echo "已安装 $dest"
}

install_jk_agent_schedule "$HOME/.codex/skills"
install_jk_agent_schedule "$HOME/.workbuddy/skills"
install_jk_agent_schedule "$HOME/.dsh/skills"
```

更新已有版本时，先检查本地修改，再按上面的文件清单替换对应文件。

### 3. 在客户端中调用

| 客户端 | 实测用户级安装目录 | 调用方法 |
| --- | --- | --- |
| [Codex](https://learn.chatgpt.com/docs/build-skills) | `~/.codex/skills/jk-agent-schedule/` | 在目标项目新建本地会话，输入 `$jk-agent-schedule` 后描述需求 |
| [WorkBuddy](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Skills-Market) | `~/.workbuddy/skills/jk-agent-schedule/` | 进入「专家·技能·连接器 → 技能 → 已安装 → 用户自定义」，打开该技能，点击「去试试」 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/skill/skill-filesystem/README.zh.md) | `~/.dsh/skills/jk-agent-schedule/` | 选择工作区，新建会话，输入 `/jk-agent-schedule` 并选中该技能 |

首次使用可以先发一句「只规划每天 9 点的日报巡检，给出读取范围、缺失处理和模型建议，不写文件，不创建任务」。如果客户端没有发现技能，先确认安装目录下直接包含 `SKILL.md`，再新建会话或重启客户端。

## 实际使用案例

下面的提示词可以直接复制。将目录和文件名换成你项目中的实际位置。**只有明确希望任务开始运行时，才发送含“创建并启用”的指令。**

### Codex · 两项任务使用不同推理强度

在项目的本地会话中发送第一条消息。

```text
$jk-agent-schedule 按上海时间规划两项任务，先给我看计划，不写入。
RPT01 日报巡检，每天 09:00 只检查 reports/YYYY-MM-DD/ 下昨天的
orders.csv 和 summary.md 是否存在且非空。列出缺项，不读正文，不补写。
RPT02 异常归因，每天 17:00 只读截至昨天连续 14 天的 summary.md，
对照最近 7 天与此前 7 天的订单量。列出差异、可能原因、依据和反例。
数据不足时列出缺失日期，不猜原因。两项都只在任务结果中报告，不外发。
请从当前可用模型中逐项选择，巡检用 medium，归因用 high。
```

核对方案后，可以在同一会话中继续。

```text
允许将以上两项合并到当前项目的 自动化/任务.json，保留其他任务。
先查重，只注册缺少的任务，保持新任务暂停。回读并列出每项保存的
时间、模型、推理强度和状态。若有冲突，先报告差异，不覆盖。
```

确认其中一项后，可以单独要求「只启用 RPT01，RPT02 继续暂停」。若客户端没有返回可核验的下次执行时间，请到 Scheduled 核对。后续可说「只读核查昨天的 RPT01 有没有漏跑或重复，查不到运行记录就说明」。

### WorkBuddy · 低成本检查待处理文档

在「去试试」打开的会话中发送。

```text
在当前项目规划“收件箱巡检”，每天北京时间 10:00 统计 inbox/ 里
修改过的 PDF。只读取文件名和修改时间，范围为昨天 00:00 到今天
00:00 之前。列出文件名和数量，没有文件就报 0，无法访问则报错。
优先选已核实可用的免费模型，否则建议快速模式。只用默认权限，
不推送，不添加连接器。先给我看表单草案，不创建。
```

如果可用工具能核实这些设置，可以再要求「按已确认的表单创建并启用，保存后重新打开编辑页核对」。若当前会话无法操作表单，可按草案在「定时任务 → 新建」中填写。保存前关闭“允许完全访问”，确认目录、模型和通知选项。

### DeepSeek Harness · 明天只做一次发布前检查

在目标工作区中发送。这个例子会授权创建并启用一项单次任务。

```text
/jk-agent-schedule 明天北京时间 15:00 创建并启用一次“发布前检查”。
绑定当前工作区，每次新建会话。仅对照 README.md 与 CHANGELOG.md
中的最新版本号，引用对应行，报告一致、不一致或缺少信息。
不修改文件、不执行发布、不联网。模型只需建议，接受客户端默认配置。
创建前查重，创建后回读具体日期、时区、工作区和状态，不立即执行。
```

如果必须固定某个模型或推理强度，请改为只生成草案。任务详情中的工作区和会话预设无法证明执行时使用了哪个模型。

## 运行与排查

- **任务由谁执行？** 由所选桌面客户端调度。计划运行期间请保持电脑唤醒、客户端运行、项目目录可访问，并确保所需模型服务可用。
- **为什么只返回草案？** 当前会话可能缺少定时工具或桌面操作权限，也可能无法核实目录、预算、模型或启用状态。先看回复中列出的未确认项。
- **怎样确认已经生效？** 先查任务列表中的状态和下次时间，触发后再核对运行记录与产物。Codex 的 `运行/注册记录.md` 记录配置变更，执行结果需另查。

[任务设计与选模](references/planning.md) · [Codex 清单与操作](references/desktop.md) · [WorkBuddy 和 Harness 操作](references/desktop-agents.md) · [MIT 许可证](LICENSE)
