---
name: modeltrace-check
description: 用 ModelTrace 在 Codex 中一次性检测当前所选模型的输出指纹。明确要求检测疑似静默换模时使用；自动生成三组临时探针、用本地指纹库评分并在聊天中返回结果。不做后台监控，不评估编程能力。
---

# ModelTrace 一键检测

用户明确要求检测时，在当前聊天运行以下命令。把 `<skill-dir>` 替换为本文件所在的绝对目录：

```text
node "<skill-dir>/scripts/check.mjs"
```

一次调用最多发出三次 Codex 模型请求，使用当前聊天已记录的模型、渠道和推理档位；各次采样在独立临时聊天中进行，不复制对话历史。使用已有 Codex 登录，不需要额外 API Key，也不需要运行本地网页版。不要自己生成样本、改用子代理或自动重试。

完整显示命令输出的简短结果，包括是否相符、所选模型、最接近的指纹、有效样本数和可用的用量。证据不足或未测成时报告原因，不把故障算作不匹配。相符或不符都只反映这批新请求，不认证模型身份、也不衡量代码质量。

首次安装或排查时可运行 `node "<skill-dir>/scripts/check.mjs" doctor`：验证本机连接、模型配置和临时聊天能力，但不发送任何模型请求。Windows 若 app-server 明确因 Codex 本地状态目录权限而无法启动，使用 Codex 正常的命令审批流程运行同一命令；用户拒绝即停止，不改权限配置，也不换账号或入口。找不到运行时时，可将 `MODELTRACE_CODEX_PATH` 指向本机已核实的 Codex 可执行文件。

## 只有 Codex CLI

如果用户指定 CLI，或这台设备无法启动 `codex app-server`，改用下面的模式。把示例的型号、推理档位和渠道换成用户当前所选的值；如果不确定，先请用户确认，不要用默认值代替。诊断时保留 `doctor`；真正检测时去掉它，一次至多请求三次，不尝试另一渠道。

```text
node "<skill-dir>/scripts/check.mjs" doctor --cli --model gpt-6.2-sol --effort xhigh --provider openai
```

本模式调用三个独立的 `codex exec --ephemeral`，无需启动独立的 app-server 子命令，但 Codex CLI 内部仍需正常的登录和可写状态目录。当前 Codex 工具环境如果把 `CODEX_HOME` 挂成只读，请在设备的正常终端运行，或使用下面的离线方式；不要绕过沙盒，也不要复制凭据。

## 只读环境：手动采样，离线评分

1. 用 `node "<skill-dir>/scripts/check.mjs" prompts > probes.json` 输出三条题目。
2. 在三次独立的 Codex CLI 新聊天中，使用相同的模型、渠道和档位，分别问这三条题目。把完整回答填回文件里对应的 `text` 字段，不修改 `expected_count`。
3. 用 `node "<skill-dir>/scripts/check.mjs" score --model gpt-6.2-sol --effort xhigh --provider openai --samples probes.json` 评分，仍需把示例型号、档位和渠道替换成真实选择值。`prompts` 和 `score` 均不启动 Codex、不读取登录配置、不发送请求。

探针生成器、v6 评分、参考库及 app-server 传输代码来自 [ModelTrace `09a0ae5`](https://github.com/xqy2006/ModelTrace/tree/09a0ae5009d943aa6cb5dd3c914b83b7e70826ac)，随 skill 固定打包（MIT）。离线评分只需 Node.js 22+；自动采样还需兼容的 Codex 运行时。
