import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, realpath, rmdir } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppServerClient, codexExecutable } from "./app-server-client.mjs";
import { generateChallenges } from "./challenge-browser.mjs";
import { analyzeGlobalOutputs } from "./fingerprint-core.mjs";

const MAX_TAIL = 8 * 1024 * 1024;
const TIMEOUT_MS = 240_000;
const bankFile = new URL("../assets/unified_bank.json", import.meta.url);
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const clean = (s) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s);
const usageKeys = ["inputTokens", "outputTokens"];

async function loadBank() {
  return JSON.parse(await readFile(bankFile, "utf8"));
}

export function contextSettings(lines) {
  // Only parse turn_context metadata. Never return message records or prompt text.
  for (const line of [...lines].reverse()) {
    if (!/"type"\s*:\s*"turn_context"/.test(line)) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type !== "turn_context") continue;
    const p = row.payload ?? {};
    if (clean(p.model) && clean(p.effort)) return { model: p.model, effort: p.effort };
    break; // Never substitute a previous turn's configuration.
  }
  throw new Error("没有找到当前聊天最新的模型与推理档位元数据。请先完成一轮对话，再调用检测。");
}

async function localSettings(thread, id, env) {
  if (!thread.path || !path.isAbsolute(thread.path)) throw new Error("当前聊天没有可定位的本地设置记录。");
  const root = await realpath(path.join(env.CODEX_HOME || path.join(homedir(), ".codex"), "sessions"));
  const file = await realpath(thread.path);
  const relative = path.relative(root, file);
  if (relative.startsWith("..") || path.isAbsolute(relative) || !path.basename(file).toLowerCase().endsWith(`-${id.toLowerCase()}.jsonl`)) {
    throw new Error("本地设置记录不属于当前聊天，已停止检测。");
  }
  const fd = await open(file, "r");
  try {
    const { size } = await fd.stat();
    const start = Math.max(size - MAX_TAIL, 0);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fd.read(buf, 0, buf.length, start);
    const lines = buf.toString("utf8", 0, bytesRead).split("\n");
    if (start > 0) lines.shift();
    return contextSettings(lines);
  } finally { await fd.close(); }
}

async function verifiedSettings(client, id, env) {
  let payload;
  try { payload = await client.request("thread/read", { threadId: id, includeTurns: false }); }
  catch { throw new Error("Codex 无法定位当前聊天；请在要检测的 Codex 聊天中调用。"); }
  const t = payload?.thread;
  if (t?.id !== id || !clean(t.modelProvider)) throw new Error("未能核对当前聊天及其模型渠道，未发送探针。");
  const latest = clean(t.model) && (clean(t.reasoningEffort) || t.reasoningEffort === null)
    ? { model: t.model, effort: t.reasoningEffort }
    : await localSettings(t, id, env);
  return { ...latest, provider: t.modelProvider };
}

async function connect(env) {
  const executable = await codexExecutable(env);
  const proc = spawn(executable, ["app-server", "--stdio", "-c", "features.hooks=false", "-c", "notify=[]"], {
    env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const client = new AppServerClient(proc);
  let localStateBlocked = false;
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (s) => { if (/failed to initialize (sqlite )?state runtime/i.test(s)) localStateBlocked = true; });
  try {
    await client.request("initialize", { clientInfo: { name: "modeltrace_check", version: "0.1.0" }, capabilities: { experimentalApi: true } });
    client.write({ method: "initialized" });
    return client;
  } catch {
    await client.close();
    throw new Error(localStateBlocked
      ? "Codex app-server 无法访问本地状态目录；请在 Codex 正常审批下重新执行，或在具有该用户 Codex 状态目录权限的终端中运行。"
      : "无法连接本机 Codex app-server；请核对 Codex 可执行文件和版本。");
  }
}

export async function prepareFresh(client, settings, cwd, count, sourceId) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    let r;
    try {
      r = await client.request("thread/start", {
        ephemeral: true, cwd, model: settings.model, modelProvider: settings.provider,
        sandbox: "read-only", approvalPolicy: "never", allowProviderModelFallback: false,
        config: { ...(settings.effort ? { model_reasoning_effort: settings.effort } : {}), web_search: "disabled" },
      }, 30_000);
    } catch { throw new Error("Codex 无法创建指定配置的临时聊天，未发送探针。"); }
    if (!r?.thread?.id || r.thread.id === sourceId || ids.includes(r.thread.id)
      || !r.thread.ephemeral || r.thread.path || r.thread.forkedFromId || r.thread.turns?.length) {
      throw new Error("运行时未创建独立的无历史临时聊天，未发送探针。");
    }
    if (r.model !== settings.model || r.modelProvider !== settings.provider || r.reasoningEffort !== settings.effort) {
      throw new Error("临时聊天的模型、渠道或推理档位与当前聊天不一致，未发送探针。");
    }
    ids.push(r.thread.id);
  }
  return ids;
}

export function runSample(client, threadId, challenge, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false; let turnId; let final = ""; let unphased = ""; let usage;
    const finish = (reason) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.listeners.delete(onEvent);
      if (reason && turnId) client.request("turn/interrupt", { threadId, turnId }, 2500).catch(() => {});
      const text = reason ? "" : (final || unphased);
      resolve({ text, expected_count: challenge.expected_count, usage, reason: reason || (text ? null : "没有收到最终回答") });
    };
    const onEvent = ({ method, id, params = {} }) => {
      if (params.threadId !== threadId) return;
      if (id !== undefined || (method === "item/started" && !["userMessage", "agentMessage", "reasoning"].includes(params.item?.type))) {
        finish("探针尝试调用工具或请求审批");
      } else if (method === "turn/started") {
        turnId = params.turn?.id;
      } else if (method === "item/completed" && params.item?.type === "agentMessage") {
        if (["final", "final_answer"].includes(params.item.phase)) final = params.item.text ?? "";
        else if (params.item.phase == null) unphased = params.item.text ?? "";
      } else if (method === "thread/tokenUsage/updated" && params.tokenUsage?.last) {
        usage = params.tokenUsage.last;
      } else if (method === "turn/completed") {
        finish(params.turn?.status === "completed" ? null : "探针未正常完成");
      } else if (method === "error" && !params.willRetry) {
        finish("渠道未完成模型请求");
      }
    };
    const timer = setTimeout(() => finish("等待回答超时"), timeoutMs);
    client.listeners.add(onEvent);
    client.exited.then(() => finish("Codex 检测进程提前退出"));
    client.request("turn/start", { threadId, input: [{ type: "text", text: challenge.prompt }] }, Math.min(timeoutMs, 30_000))
      .then((r) => {
        const actual = r?.turn?.id;
        if (!actual || (turnId && actual !== turnId)) finish("运行时返回了不一致的轮次");
        else if (done && !turnId) client.request("turn/interrupt", { threadId, turnId: actual }, 2500).catch(() => {});
        else turnId = actual;
      })
      .catch(() => finish("未能启动探针"));
  });
}

export function summarize(samples, settings, bank) {
  const sum = (k) => samples.every((s) => Number.isSafeInteger(s.usage?.[k]))
    ? samples.reduce((n, s) => n + s.usage[k], 0).toLocaleString("zh-CN") : "未完整返回";
  let report;
  try { report = analyzeGlobalOutputs(samples, bank); } catch (e) {
    if (!/没有可用回答/.test(e.message)) throw e;
  }
  const n = report?.used_outputs ?? 0;
  const accepted = n === 3 ? report.accepted_model : null;
  const verdict = accepted === settings.model ? "指纹相符" : accepted ? "指纹不符（建议复测）" : "证据不足";
  const output = [
    `**ModelTrace：${verdict}**`,
    `- 所选型号：${settings.model}（渠道：${settings.provider}；推理档位：${settings.effort ?? "默认"}）`,
    `- 有效样本：${n}/3`,
  ];
  if (report) {
    output.push(`- 最接近的库内指纹：${report.prediction_name}（上游归因分数 ${(100 * report.probability).toFixed(1)}%，不等于真实模型身份的概率）`);
  }
  if (accepted) {
    output.push(`- 本地归因通过阈值：${report.accepted_model_name}`);
  } else if (n === 3) {
    output.push(`- 未通过归因阈值：${report.reject_reason_zh || "候选证据不足"}`);
  } else {
    const rejected = samples.flatMap((s, i) => report?.diagnostics?.[i]?.accepted ? [] : [`第 ${i+1} 组：${s.reason || "有效数字不足"}`]);
    output.push(`- 未归因：${rejected.join("；")}`);
  }
  output.push(`- 探针 Token：输入 ${sum(usageKeys[0])} · 输出 ${sum(usageKeys[1])}`);
  return output.join("\n");
}

async function main(args, env = process.env) {
  const command = args[0] || "check";
  if (args.length > 1 || !["check", "doctor"].includes(command)) throw new Error("用法：node check.mjs [doctor]");
  const id = env.CODEX_THREAD_ID || env.CODEX_SESSION_ID;
  if (!idPattern.test(id || "")) throw new Error("无法定位当前 Codex 聊天，请在待测聊天内调用。");
  const bank = await loadBank();
  const client = await connect(env);
  let scratch;
  try {
    const settings = await verifiedSettings(client, id, env);
    if (!bank.models.some((m) => m.id === settings.model)) {
      return `**ModelTrace：型号不在指纹库中**\n\n所选型号：${settings.model}。没有发送探针。`;
    }
    scratch = await mkdtemp(path.join(tmpdir(), "modeltrace-check-"));
    const ids = await prepareFresh(client, settings, scratch, command === "doctor" ? 1 : 3, id);
    if (command === "doctor") {
      return `ModelTrace 自检通过：${settings.model} / ${settings.provider} / ${settings.effort ?? "默认"}；已确认临时聊天配置，无模型请求。指纹库：${bank.models.length} 个模型。`;
    }
    const challenges = generateChallenges(3).map((c) => ({
      ...c, prompt: c.prompt + "\n仅直接输出整数序列，不要调用工具、运行代码或让其他模型代答。",
    }));
    const samples = await Promise.all(ids.map((tempId, i) => runSample(client, tempId, challenges[i])));
    return summarize(samples, settings, bank);
  } finally {
    await client.close();
    if (scratch) await rmdir(scratch).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(await main(process.argv.slice(2))); }
  catch (err) { console.error(`**ModelTrace：执行失败**\n\n${err.message}`); process.exitCode = 1; }
}
