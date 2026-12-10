# ModelTrace Check for Codex

`$modeltrace-check` 是一个一次性的 Codex Skill。它使用 [ModelTrace](https://github.com/xqy2006/ModelTrace) 的三条数字生成挑战和本地 v6 指纹库，判断新请求的回答是否与指定模型的参考指纹相符。

**它不测编程能力，也不能证明后台实际使用了哪个模型。** 三次探针使用独立的空白聊天，不会复现工作聊天的历史、路由或系统上下文；单次不符值得复测，但不是静默换模的定论。

## 安装和更新

需要 Node.js 22+。自动采样需要已登录、支持临时聊天的 Codex；离线评分只需要 Node.js。不用另外启动 ModelTrace 网页，也不用另填 API Key。

**Windows PowerShell**

```powershell
New-Item -ItemType Directory -Force "$HOME\.agents\skills" | Out-Null
git clone https://github.com/jok-w/model_track_test.git "$HOME\.agents\skills\modeltrace-check"
```

**macOS / Linux**

```sh
mkdir -p "$HOME/.agents/skills"
git clone https://github.com/jok-w/model_track_test.git "$HOME/.agents/skills/modeltrace-check"
```

仓库是公开的，下载不用 SSH。如果已经用 Git 安装，在本机 Skill 目录里运行 `git pull --ff-only`；如果之前是手工复制，更新那一份，不要在两个目录安装同名 Skill。

## 使用

### 在 Codex 聊天里一键检测

在想检测的聊天里发送 **`$modeltrace-check`**。默认通过 Codex app-server 读取当前请求配置，再用同样配置启动三个不带历史的临时聊天。脚本返回有效样本数、最接近的库内指纹、是否通过归因阈值和可取得的 Token 用量。不运行后台监控，也不自动重试。

### 只有 Codex CLI

在 Skill 目录里运行。把示例的模型、推理档位和渠道替换成实际选择；`openai` 是官方渠道的示例。

```sh
# 自检，不消耗探针额度
node scripts/check.mjs doctor --cli --model gpt-6.2-sol --effort xhigh --provider openai

# 正式检测，最多发出三次模型请求
node scripts/check.mjs --cli --model gpt-6.2-sol --effort xhigh --provider openai
```

这个模式直接使用 `codex exec --ephemeral`，不启动独立的 `codex app-server` 子命令。它仍需要可写的 `CODEX_HOME`，且自检不会验证登录状态或真实模型响应。如果只有 Codex 内部工具的沙盒限制了写入，可改在设备的正常终端运行。找不到可执行文件时，可将 `MODELTRACE_CODEX_PATH` 设为已核实的本机 Codex 可执行文件。

如果旧版脚本的 CLI 自检通过，但三组探针都在约四分钟后超时，请更新 Skill。修复后的脚本会在启动每个 CLI 子进程后关闭它的标准输入，让 Codex 开始处理通过命令行传入的题目。

### 状态目录只读：手动采样，离线评分

1. 用 `node scripts/check.mjs prompts > probes.json` 生成三道题。
2. 使用相同的模型、推理档位和渠道，新开三个 Codex 聊天，各回答一道题。将完整回答填回对应的 `text`，保留 `expected_count`。
3. 用下方命令评分，按实际设置替换示例参数：

```sh
node scripts/check.mjs score --model gpt-6.2-sol --effort xhigh --provider openai --samples probes.json
```

`prompts` 和 `score` 不启动 Codex，不读登录配置，也不发网络请求。手动向 Codex 提问仍消耗正常额度。

## 参考库与许可证

本项目沿用 [ModelTrace `09a0ae5`](https://github.com/xqy2006/ModelTrace/tree/09a0ae5009d943aa6cb5dd3c914b83b7e70826ac) 的挑战生成器、v6 评分、22 个候选模型的参考库和 app-server 传输代码。详见 [LICENSE](LICENSE) 和 [SKILL.md](SKILL.md)。
