export interface ResumeTarget {
  session_id?: string;
  agent?: string;
  supported: boolean;
  kind: "terminal" | "codex_thread" | "not_supported";
  label?: string;
  cwd?: string;
  command?: string[];
  display_command?: string;
  capabilities: string[];
  reason?: string;
  reason_code?: string;
  codex_thread_url?: string | null;
}

export function canOpenResumeTerminal(target: ResumeTarget | null | undefined): boolean {
  return Boolean(
    target?.supported &&
    target.kind === "terminal" &&
    target.capabilities.includes("open_terminal")
  );
}

export function resumeCommandText(target: ResumeTarget | null | undefined): string {
  if (!target?.supported) return "";
  if (target.display_command) return target.display_command;
  if (Array.isArray(target.command) && target.command.length > 0) return target.command.join(" ");
  return "";
}

export function resumeTargetMessage(target: ResumeTarget | null | undefined): string {
  if (!target) return "正在识别继续工作入口。";
  if (!target.supported) return target.reason || "当前会话暂不支持继续工作。";
  if (canOpenResumeTerminal(target)) {
    return `将在本机终端中打开：${target.display_command || target.command?.join(" ") || "恢复命令"}`;
  }
  if (target.capabilities.includes("copy_command")) {
    return `可以复制恢复命令：${target.display_command || target.command?.join(" ") || "恢复命令"}`;
  }
  return target.reason || "已识别会话，但没有可执行的继续工作动作。";
}
