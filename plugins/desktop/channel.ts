// The channel a new install starts with: a notification on this computer that there's something to look at. It can't take
// an answer; `agent-autoloop status` shows the card and `agent-autoloop answer` answers it.
//   "channels": { "desktop": { "key": "…" } } in config.json
//   "channels": { "desktop": { "name": "桌面通知" } } in rules.json
import { execFile, spawnSync } from "node:child_process";
import { deliverCard, pendingCards, type Card, type ChannelContext } from "../../host/channels.ts";
import { POWERSHELL, powershell } from "../../host/command.ts";

const WORDS = "运行 agent-autoloop status 查看";
const TITLE = "Agent 问你一个问题";
// A notice asks nothing: under the question's heading, a round that is simply done reads as one waiting on you.
const NOTICE = "Agent 告诉你一件事";
const APPLESCRIPT = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];

/**
 * A card's title is whatever an Agent wrote, so it's only ever an argument, never part of a script. The `--` is what keeps
 * it one when it starts with a dash: without it osascript takes a title of `-e` as more script to run.
 */
export function notifyCommand(
  title: string,
  kind: Card["kind"],
  platform: string = process.platform,
): [string, string[]] {
  const head = kind === "notice" ? NOTICE : TITLE;
  const body = `${title}\n${WORDS}`;
  if (platform === "win32") {
    const data = Buffer.from(JSON.stringify({ title: head, body })).toString("base64");
    const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
      $words = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json
      Add-Type -AssemblyName System.Windows.Forms, System.Drawing
      $icon = [Windows.Forms.NotifyIcon]::new()
      try {
        $icon.Icon = [Drawing.SystemIcons]::Information
        $icon.BalloonTipTitle = $words.title
        $icon.BalloonTipText = $words.body
        $icon.Visible = $true
        $icon.ShowBalloonTip(5000)
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Seconds 5
      } finally { $icon.Dispose() }`;
    return [
      POWERSHELL,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
    ];
  }
  if (platform === "darwin") return ["osascript", [...APPLESCRIPT.flatMap((line) => ["-e", line]), "--", head, body]];
  return ["notify-send", ["--", head, body]];
}

function hasDesktop() {
  if (process.platform === "win32") {
    return (
      powershell(
        "$session=(Get-Process -Id $PID).SessionId; [string][bool](@(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session }).Count)",
      ) === "True"
    );
  }
  if (process.platform === "darwin") {
    return spawnSync("launchctl", ["print", `gui/${process.getuid!()}`], { stdio: "ignore" }).status === 0;
  }
  return process.platform === "linux" && Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/** Not the sync call the other channels get away with: this runs in the hub's own process, and may wait on a dialog. */
function show(title: string, kind: Card["kind"]) {
  const [program, args] = notifyCommand(title, kind);
  return new Promise<void>((resolve, reject) => {
    execFile(program, args, { timeout: 30_000, windowsHide: true }, (error) => (error ? reject(error) : resolve()));
  });
}

export default async function desktop(channel: ChannelContext) {
  let available = false;
  for await (const card of pendingCards(channel, "连不上中台：")) {
    const { id, ref, title, rule, kind } = card;
    if (ref) {
      await deliverCard(channel, card, ref, `卡片 ${id} 的桌面通知更新没报回中台：`);
      continue;
    }
    // A login task can start before the desktop does. Stop probing once it appears.
    available ||= hasDesktop();
    if (!available) {
      await deliverCard(channel, card, `skipped-${id}`, `卡片 ${id} 跳过桌面通知的结果没报回中台：`);
      continue;
    }
    await deliverCard(
      channel,
      card,
      async () => {
        await show(rule && rule !== title ? `${title}\n来源：${rule}` : title, kind);
        return `shown-${id}`;
      },
      `卡片 ${id} 已发出，但送达结果没报回中台：`,
      `卡片 ${id} 的桌面通知没发出：`,
    );
  }
}
