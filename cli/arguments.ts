// Command grammar and help. Validate the same arguments the handler will receive, before it can do any work.
import { HOME, RULES_FILE } from "../host/home.ts";

export const HELP = `Agent 自动化中台

  agent-autoloop init [--agent claude|codex] [--command '某个命令 {prompt}'] [--port 3350] [--no-service]
                                    在这台电脑上装好：一个人一台电脑就够
  agent-autoloop try                     用你的 Agent 跑一遍完整流程
  agent-autoloop wakeups [规则] [--limit 条数] [--json]  按触发原因核对历史轮次和用量（默认最近 100 条）
  agent-autoloop why <第几轮> [--json]  查看时间线；--json 输出原始事实
  agent-autoloop conformance <地址> --config <测试凭据文件>
                                    在测试中台上检查协议
  agent-autoloop status [--json]         现在什么情况：谁在线、等你什么、在做什么、做过什么、花了多少
                                     --json 输出 /v1/state 的原始结构，给脚本用
  agent-autoloop runs [规则] [--before <第几轮>] [--json]
                                    列出做完的轮次，可以只看一条规则、往前翻；细节再用 why
  agent-autoloop answer <卡片> [序号] [--text 别的想法]
                                    回答一张卡片；通知不用写序号
  agent-autoloop resolve <卡片> <结果>   这件事不用决定了，写一句结果
  agent-autoloop doctor                  查哪里没配好
  agent-autoloop check [文件]            检查规则文件，不碰中台；不写文件就查 rules.json
  agent-autoloop rules explain [文件]    按本机 rules.json（或指定草稿）说明生效的规则、Agent、通道和下次定时
  agent-autoloop pause <规则> [--reason 原因] [--until 时间]
                                    暂停一条规则：到点不跑、来事件不接也不排队，直到恢复
  agent-autoloop resume <规则>
                                    恢复，列出暂停期间跳过的事件；错过的时段不补跑
  agent-autoloop replay <规则> --since <时间>
                                    补跑这条规则从这个时间起暂停时跳过的事件，每条只补一次
  agent-autoloop run <规则> [--subject 对象] [--reason 说明]
                                    立即运行一轮，照常排队派活
  agent-autoloop emit <类型> [--dry-run] [--subject x] [--summary x] [--detail x] [--link x] [--id x] [--key 来源密钥]
                                    发一条事件；--dry-run 只预演会派给谁，不连接中台
  agent-autoloop tell <编号> [--task 定时任务名]
                                    直接告诉你一件事，内容从标准输入读
  agent-autoloop ask --task <定时任务名>
                                    定时任务问你一件事：标准输入传回执那样的 ask；你答了，它的 Agent 在 cwd 接着做
  agent-autoloop stop <第几轮>           停掉一轮
  agent-autoloop key new <source|worker|channel|owner> <名字>
                                    新建一把密钥（只显示这一次）
  agent-autoloop key list                有哪些密钥
  agent-autoloop key remove <种类> <名字>  立即收回一把密钥
  agent-autoloop add <git 地址>           安装插件，不自动更新
  agent-autoloop mcp                      用标准输入输出连接 MCP 客户端
  agent-autoloop join <中台地址> --worker <名字> --key <密钥> [--no-service]
                                    另一台电脑只接活时用
  agent-autoloop backup [目录]           备份数据库、主密钥、配置、规则和 secrets.env；不填目录就放在 ~/.agent-autoloop/backups
  agent-autoloop restore <目录> [--yes]  停掉中台后，用一次备份恢复本机数据
  agent-autoloop update                  更新到最新发布的版本
  agent-autoloop uninstall [--yes]       卸载程序并保留数据；--yes 跳过确认
  agent-autoloop --version               版本和当前提交
  agent-autoloop help                    这份说明
  agent-autoloop up                      启动（平时由系统服务调用）
  agent-autoloop service install|remove  系统服务

配置和数据在 ${HOME}。规则在 ${RULES_FILE}，改了自动生效。`;

const INIT_USAGE = `用法：agent-autoloop init [--agent claude|codex] [--command '某个命令 {prompt}'] [--port 3350] [--no-service]

  --agent      只接这个 Agent：claude 或 codex。不写就接本机装好的全部
  --command    改用别的命令行 Agent；{prompt} 会作为一个独立参数传进去，带空格的路径用引号括起来；
               这台电脑上找不到这个程序就不装
  --port       中台监听的端口，默认 3350
  --no-service 先不装系统服务，之后手动运行 agent-autoloop up`;

const TRY_USAGE = `用法：agent-autoloop try

用本机接好的 Agent 跑一遍完整流程：提问，进程退出等你回复，你拍板，它接着干完。`;

const STATUS_USAGE = `用法：agent-autoloop status [--json]

现在什么情况：谁在线、等你什么、在做什么、做过什么、花了多少。
  --json  输出 /v1/state 的原始结构，给脚本和看板用`;

const RUNS_USAGE = `用法：agent-autoloop runs [规则] [--before <第几轮>] [--json]

列出做完的轮次，新的在前，一次 20 轮：编号、结束时间、怎么样了、规则和结果。
  规则      只看这一条规则的
  --before  从这一轮往前列，接着上一次列到的地方
  --json    输出这些轮次的原始结构和下一页的 before，给脚本用`;

const UPDATE_USAGE = `用法：agent-autoloop update

更新到最新发布的版本。没有参数。`;

const UNINSTALL_USAGE = `用法：agent-autoloop uninstall [--yes]

卸载程序并保留规则、密钥和记录。
  --yes  跳过确认`;

const RESTORE_USAGE = `用法：agent-autoloop restore <目录> [--yes]

恢复会替换本机的数据库、主密钥、配置、规则和 secrets.env；先停掉中台，--yes 跳过确认。`;

type CommandSyntax = { flags: string[]; positionals: number | Record<string, number>; usage: string };

/** What each command reads besides its own words, and how to use it. */
const TAKES = {
  add: { flags: [], positionals: 1, usage: "用法：agent-autoloop add <git 地址>" },
  answer: { flags: ["text"], positionals: 2, usage: "用法：agent-autoloop answer <卡片> [序号] [--text 别的想法]" },
  ask: {
    flags: ["task"],
    positionals: 0,
    usage: `用法：agent-autoloop ask --task <定时任务名>，问题从标准输入读：
  { "title": "…", "text": "…", "options": ["…", "…"], "recommend": 0, "about": "留给接着做的", "key": "这件事的固定名字" }
rules.json 里这个定时任务要写 cwd；你答了，中台叫醒它的 Agent 在 cwd 照 skill、prompt 接着做。`,
  },
  backup: { flags: [], positionals: 1, usage: "用法：agent-autoloop backup [目录]" },
  check: { flags: [], positionals: 1, usage: "用法：agent-autoloop check [文件]" },
  conformance: {
    flags: ["config"],
    positionals: 1,
    usage: "用法：agent-autoloop conformance <测试中台地址> --config <测试凭据文件>",
  },
  doctor: { flags: [], positionals: 0, usage: "用法：agent-autoloop doctor" },
  emit: {
    flags: ["dry-run", "subject", "summary", "detail", "link", "id", "key"],
    positionals: 1,
    usage:
      "用法：agent-autoloop emit <类型> [--dry-run] [--subject x] [--summary x] [--detail x] [--link x] [--id x] [--key 来源密钥]",
  },
  help: { flags: [], positionals: 0, usage: HELP },
  init: { flags: ["agent", "command", "port", "no-service"], positionals: 0, usage: INIT_USAGE },
  join: {
    flags: ["worker", "key", "no-service"],
    positionals: 1,
    usage: "用法：agent-autoloop join <中台地址> --worker <名字> --key <密钥> [--no-service]",
  },
  key: {
    flags: [],
    positionals: { list: 1, new: 3, remove: 3 },
    usage: `用法：agent-autoloop key new <source|worker|channel|owner> <名字>
      agent-autoloop key list
      agent-autoloop key remove <种类> <名字>`,
  },
  mcp: { flags: [], positionals: 0, usage: "用法：agent-autoloop mcp" },
  pause: {
    flags: ["reason", "until"],
    positionals: 1,
    usage: "用法：agent-autoloop pause <规则> [--reason 原因] [--until 时间]",
  },
  // Only its first word is read as anything: the rest is a result in someone's own words, dashes and all.
  resolve: { flags: [], positionals: 1, usage: "用法：agent-autoloop resolve <卡片> <结果>" },
  restore: { flags: ["yes"], positionals: 1, usage: RESTORE_USAGE },
  resume: { flags: [], positionals: 1, usage: "用法：agent-autoloop resume <规则>" },
  replay: {
    flags: ["since"],
    positionals: 1,
    usage: "用法：agent-autoloop replay <规则> --since <时间>（恢复时打印的就是这条命令）",
  },
  rules: { flags: [], positionals: 2, usage: "用法：agent-autoloop rules explain [文件]" },
  runs: { flags: ["before", "json"], positionals: 1, usage: RUNS_USAGE },
  wakeups: {
    flags: ["limit", "json"],
    positionals: 1,
    usage: "用法：agent-autoloop wakeups [规则] [--limit 正整数] [--json]",
  },
  run: {
    flags: ["subject", "reason"],
    positionals: 1,
    usage: "用法：agent-autoloop run <规则> [--subject 对象] [--reason 说明]",
  },
  service: { flags: [], positionals: 1, usage: "用法：agent-autoloop service install|remove" },
  status: { flags: ["json"], positionals: 0, usage: STATUS_USAGE },
  stop: { flags: [], positionals: 1, usage: "用法：agent-autoloop stop <第几轮>" },
  tell: {
    flags: ["task"],
    positionals: 1,
    usage: "用法：agent-autoloop tell <编号> [--task 定时任务名]，内容从标准输入读",
  },
  try: { flags: [], positionals: 0, usage: TRY_USAGE },
  uninstall: { flags: ["yes"], positionals: 0, usage: UNINSTALL_USAGE },
  up: { flags: [], positionals: 0, usage: "用法：agent-autoloop up" },
  update: { flags: [], positionals: 0, usage: UPDATE_USAGE },
  why: { flags: ["json"], positionals: 1, usage: "用法：agent-autoloop why <第几轮> [--json]" },
  "--help": { flags: [], positionals: 0, usage: HELP },
  "-h": { flags: [], positionals: 0, usage: HELP },
  "--version": { flags: [], positionals: 0, usage: "用法：agent-autoloop --version" },
} satisfies Record<string, CommandSyntax>;

export type Command = keyof typeof TAKES;
export const isCommand = (word: string): word is Command => Object.hasOwn(TAKES, word);
export type Flags = Record<string, string | true>;
export type Arguments = { named: Flags; rest: string[]; usage: string };
const BOOLEAN_FLAGS = new Set(["dry-run", "json", "no-service", "yes"]);
const WORDS_FLAGS = new Set(["detail", "link", "reason", "subject", "summary", "text"]);

function flags(args: string[]) {
  const named: Flags = Object.create(null);
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith("--")) {
      rest.push(args[i]);
      continue;
    }
    const eq = args[i].indexOf("=", 2);
    if (eq !== -1) {
      named[args[i].slice(2, eq)] = args[i].slice(eq + 1);
      continue;
    }
    const name = args[i].slice(2);
    if (BOOLEAN_FLAGS.has(name)) named[name] = true;
    else if (args[i + 1] !== undefined && !args[i + 1].startsWith("--")) named[name] = args[++i];
    else named[name] = true;
  }
  return { named, rest };
}
export const text = (value: string | true | undefined) => (typeof value === "string" ? value : undefined);
export const fail = (words: string): never => {
  console.error(words);
  process.exit(1);
};

/**
 * Stops at a flag the command doesn't read. A misspelt --port would otherwise install with the default in silence, and
 * --help would install at all.
 */
export function parseArguments(command: Command, words: string[]): Arguments {
  const { flags: known, positionals, usage }: CommandSyntax = TAKES[command];
  const args = command === "resolve" ? words.slice(0, 1) : words;
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    process.exit(0);
  }
  const { named, rest } = flags(args);
  const unknown = Object.keys(named).filter((name) => !known.includes(name));
  if (unknown.length) fail(`不认识的参数：${unknown.map((name) => `--${name}`).join("、")}\n\n${usage}`);
  const badBool = Object.entries(named).find(([name, value]) => BOOLEAN_FLAGS.has(name) && value !== true);
  if (badBool) fail(`--${badBool[0]} 不接参数值\n\n${usage}`);
  // Words of someone's own may be empty, as a script passing an empty variable makes them; a setting may not.
  const missing = Object.entries(named).find(
    ([name, value]) => !BOOLEAN_FLAGS.has(name) && (value === true || (value === "" && !WORDS_FLAGS.has(name))),
  );
  if (missing) fail(`--${missing[0]} 要写参数值\n\n${usage}`);
  const short = rest.find((word) => /^-[^-]/.test(word));
  if (short) fail(`不认识的参数：${short}\n\n${usage}`);
  const allowed =
    typeof positionals === "number" ? positionals : Object.hasOwn(positionals, rest[0]) ? positionals[rest[0]] : 0;
  const extra = rest.slice(allowed);
  if (extra.length) fail(`不认识的参数：${extra.join("、")}\n\n${usage}`);
  return { named, rest: command === "resolve" ? words : rest, usage };
}
