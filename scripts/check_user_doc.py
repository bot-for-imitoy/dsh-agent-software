#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_user_doc.py — docs/USER-GUIDE.zh.md 的一致性闸门（doc-drift gate）。

老板原则：文档里写到的每个配置键、工具名、命令、错误码，都必须在**代码**里真实存在；
文档一漂移，测试就红。由 test/user-doc.test.mjs 调用，也允许手动运行：

    python3 scripts/check_user_doc.py          # 人读输出，0=通过
    python3 scripts/check_user_doc.py --json   # 机读输出

检查范围（全部机械提取，不做语义理解）：
  1. 行内代码 span 里的「键样式」标识符（camelCase / snake_case / 点号路径）
     - camelCase / 点号路径 → 必须是某插件 Config schema 的配置键，
       或公司数据文件的字段名（下方 DATA_FIELDS，逐条带出处注释），
       或 set_clock 等工具的动作/枚举值（下方 EXTRA_VALUES）。
     - snake_case → 必须是注册过的工具名（代码里的 `name: '<tool>'`），
       或任务状态等数据枚举（DATA_FIELDS）。
  2. 错误码 span（E_XXX）→ 必须在 packages/**/*.js 里出现过字面量。
  3. 命令（围栏代码块 + 行内以 node/dsh/npm 开头的 span）
     - `node scripts/x.mjs` → 文件必须存在；
     - `dsh` 的子命令与 --flag → 必须出现在 `dsh --help` / `dsh headless --help` /
       `dsh web --help` 的输出里（运行时现刮），或在 CLI_ALLOWLIST 里（带理由）；
     - `npm <script>` → 必须在 package.json 的 scripts 里。
  4. 文档引用的文件路径（scripts/*.mjs、docs/*.png 等）→ 文件必须存在。

注意：这里只对「写了但不存在」报错；文档**漏写**不在此闸门范围。
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
DOC = REPO / 'docs' / 'USER-GUIDE.zh.md'
PACKAGES = REPO / 'packages'

# ---------------------------------------------------------------------------
# 内嵌「已核实数据字段」清单。每一条都在 2026-12-04 的事实盘点里对着代码或
# 真实数据根核实过（见提交说明里的核实记录）；没有出处的不许加进来。
# ---------------------------------------------------------------------------

# roles/<id>/tasks.json 字段 —— 出处：packages/agent-software-roles/lib/tasks.js
# 模块头的 *Virtual 约定注释 + createTaskRecord()。
TASK_FIELDS = {
    'id', 'roleId', 'title', 'body', 'status', 'createdAt', 'updatedAt',
    'startedAt', 'startedVirtual', 'completedAt', 'completedVirtual',
    'staleAt', 'staleAtWall', 'staleReason', 'result', 'artifacts', 'kind',
    'episode', 'pendingVirtualStamp',
}
# 任务状态 —— 出处：tasks.js sweepTaskList()/assign()/complete()。
TASK_STATUSES = {'queued', 'in_progress', 'done', 'stale', 'failed'}
# roles/<id>/state.json 字段 —— 出处：roles.js registerDefaultRoles() 写入的形状。
STATE_FIELDS = {'state', 'retired', 'sessionId', 'wakeCount', 'lastWakeAt', 'currentTask'}
# roles/<id>/inbox.jsonl 字段 —— 出处：roles.js reply()/wake() 落库记录。
INBOX_FIELDS = {'atVirtual', 'fromName', 'deliveredAt', 'message'}
# roles/<id>/wakes.jsonl —— 出处：roles.js wake() 的 `via` 字段。
WAKE_FIELDS = {'via'}
# client/inbox.jsonl / client/replies.jsonl —— 出处：agent-software-tools-client
# 与 RUNBOOK §8.5「状态单源」段。
CLIENT_FIELDS = {'askReply', 'waitReply', 'repliedTo'}
# clock.json —— 出处：agent-software-clock/lib/clock.js 落盘 + 真实数据根样本。
CLOCK_FIELDS = {
    'simMs', 'anchorDate', 'dayIndex', 'pauseReason', 'savedAt',
    'idleSkip', 'streak', 'streakFrom', 'lastTransition', 'previousTransition',
    'atVirtual', 'waitedMs', 'timedOut',
}
# events/<date>.jsonl 的 day-advance 载荷 —— 出处：CLOCK-DAY-CYCLE.md §5 + clock.js。
EVENT_FIELDS = {'fromDayIndex'}
# company.json / episode.json —— 出处：core/lib/store.js DEFAULT_COMPANY_STATE、
# roles/lib/episode.js createEpisode()。
COMPANY_FIELDS = {'createdAt', 'startedDayIndex', 'startedVirtual', 'templateId', 'isDefault'}
# profile.json —— 出处：roles.js registerDefaultRoles() 构造的 profile。
PROFILE_FIELDS = {'titleZh', 'defaultTools', 'hiringSessionId'}

DATA_FIELDS = (
    TASK_FIELDS | TASK_STATUSES | STATE_FIELDS | INBOX_FIELDS | WAKE_FIELDS
    | CLIENT_FIELDS | CLOCK_FIELDS | EVENT_FIELDS | COMPANY_FIELDS | PROFILE_FIELDS
)

# 工具的动作/枚举值等「非字段的合法标识符」。
# set_clock 的 action 取值 —— 出处：agent-software-tools-time/lib/tools.js:133 描述。
EXTRA_VALUES = {'skipToShiftEnd', 'skipToNextShift'}

# dsh 帮助里刮不到、但 2026-12-04 实测可用的 CLI 词（每条带理由）。
CLI_ALLOWLIST = {
    # `dsh plugin --profile <name> <pnpm-args...>`：add 是 pnpm 参数，
    # 不出现在 dsh 自己的 help 里（dsh --help 的 Usage 行说明了透传语义）。
    'add': 'pnpm 参数（dsh plugin 透传），实测 scripts/setup-company-profile.mjs 使用',
}

# ---------------------------------------------------------------------------
# 代码扫描
# ---------------------------------------------------------------------------


def iter_code_files():
    for path in sorted(PACKAGES.rglob('*.js')):
        parts = set(path.parts)
        if 'node_modules' in parts or 'test' in parts:
            continue
        yield path


def scan_tool_names() -> set[str]:
    """注册过的工具名：代码里的 `name: '<snake_case>'`。"""
    names: set[str] = set()
    pattern = re.compile(r"name:\s*'([a-z][a-z0-9_]*)'")
    for path in iter_code_files():
        try:
            text = path.read_text(encoding='utf-8')
        except OSError:
            continue
        for match in pattern.finditer(text):
            name = match.group(1)
            if '_' in name:
                names.add(name)
    return names


def scan_error_codes() -> set[str]:
    codes: set[str] = set()
    pattern = re.compile(r"'(E_[A-Z0-9_]+)'")
    for path in iter_code_files():
        try:
            text = path.read_text(encoding='utf-8')
        except OSError:
            continue
        codes.update(pattern.findall(text))
    return codes


def scan_config_keys() -> set[str]:
    """Config = z.object({...}) 的字段名，嵌套对象展开成 a.b 点号路径。"""
    keys: set[str] = set()
    field = re.compile(r'^(\s*)([A-Za-z_][A-Za-z0-9_]*):\s*z\.')
    for path in iter_code_files():
        try:
            text = path.read_text(encoding='utf-8')
        except OSError:
            continue
        start = text.find('export const Config = z.object({')
        if start < 0:
            continue
        depth = 0
        end = None
        for index in range(start, len(text)):
            char = text[index]
            if char == '{':
                depth += 1
            elif char == '}':
                depth -= 1
                if depth == 0:
                    end = index
                    break
        if end is None:
            continue
        block = text[start:end]
        # 缩进推层级：z.object 内字段缩进 2 格，嵌套对象内 +2。
        base_indent = None
        stack: list[tuple[int, str]] = []
        for line in block.splitlines():
            match = field.match(line)
            if match is None:
                continue
            indent = len(match.group(1))
            name = match.group(2)
            if base_indent is None:
                base_indent = indent
            while stack and stack[-1][0] >= indent:
                stack.pop()
            prefix = '.'.join(part for _, part in stack)
            keys.add(f'{prefix}.{name}' if prefix else name)
            if line.rstrip().endswith('z.object({'):
                stack.append((indent, name))
    return keys


def scan_patch_template_keys() -> set[str]:
    """setup-company-profile.mjs 写入 cordis.patch.yml 的键（模型路由等）。"""
    script = REPO / 'scripts' / 'setup-company-profile.mjs'
    keys: set[str] = set()
    if not script.exists():
        return keys
    text = script.read_text(encoding='utf-8')
    start = text.find('const patch = `')
    if start < 0:
        return keys
    end = text.find('\n`', start)
    block = text[start:end if end > 0 else len(text)]
    for match in re.finditer(r'^\s+([A-Za-z_][A-Za-z0-9_]*):', block, re.MULTILINE):
        keys.add(match.group(1))
    return keys


def scan_template_ids() -> set[str]:
    """岗位模板 id：core 自带模板文件名（如 business_analyst）。"""
    template_dir = PACKAGES / 'agent-software-core' / 'data' / 'templates'
    if not template_dir.is_dir():
        return set()
    return {path.stem for path in template_dir.glob('*.json')}


# ---------------------------------------------------------------------------
# 文档扫描
# ---------------------------------------------------------------------------

SPAN = re.compile(r'`([^`\n]+)`')
FENCE = re.compile(r'^```')
FILE_REF = re.compile(r'[\w./-]*\.(?:mjs|jsonl|json|md|png|yml)(?::\d+)?$')
KEY_CAMEL = re.compile(r'^[a-z]+(?:[A-Z][A-Za-z0-9]*)+$')
KEY_DOTTED = re.compile(r'^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)+$')
KEY_SNAKE = re.compile(r'^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$')
ERR_CODE = re.compile(r'^E_[A-Z0-9_]+$')
FILE_NAME = re.compile(r'\.(?:json|jsonl|md|mjs|js|yml|yaml|log|html|gz|png|lock)$')
DSH_CMD = re.compile(r'(?:^|[\s;|&(])dsh\s+')


def doc_inline_spans(text: str) -> list[str]:
    """行内代码 span（去掉围栏代码块）。"""
    spans: list[str] = []
    in_fence = False
    for line in text.splitlines():
        if FENCE.match(line.strip()):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        spans.extend(SPAN.findall(line))
    return spans


def doc_fence_blocks(text: str) -> list[str]:
    blocks: list[str] = []
    current: list[str] | None = None
    for line in text.splitlines():
        if FENCE.match(line.strip()):
            if current is None:
                current = []
            else:
                blocks.append('\n'.join(current))
                current = None
            continue
        if current is not None:
            current.append(line)
    return blocks


def dsh_cli_tokens() -> set[str]:
    """现刮 dsh 三个 help 面的子命令与 --flag。"""
    tokens: set[str] = set()
    for args in (['--help'], ['headless', '--help'], ['web', '--help']):
        try:
            proc = subprocess.run(
                ['dsh', *args], capture_output=True, text=True, timeout=30,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        tokens.update(re.findall(r'--[a-z][a-z0-9-]*', proc.stdout + proc.stderr))
        tokens.update(re.findall(r'dsh ([a-z][a-z0-9-]*)', proc.stdout + proc.stderr))
    return tokens


def check() -> dict:
    failures: list[str] = []
    checked = {'keys': 0, 'tools': 0, 'errors': 0, 'commands': 0, 'files': 0}

    if not DOC.exists():
        return {'ok': False, 'failures': [f'缺少文档 {DOC.relative_to(REPO)}'], 'checked': checked}

    text = DOC.read_text(encoding='utf-8')
    tool_names = scan_tool_names()
    error_codes = scan_error_codes()
    config_keys = scan_config_keys()
    patch_keys = scan_patch_template_keys()
    template_ids = scan_template_ids()
    known_idents = config_keys | patch_keys | DATA_FIELDS | EXTRA_VALUES

    # 1) 行内 span 的键/工具/错误码检查
    for span in doc_inline_spans(text):
        value = span.strip()
        if value.startswith(('node ', 'dsh ', 'npm ', 'curl ', 'pgrep ', 'ss ', 'set ', 'for ', 'cat ', 'ls ', 'DSH_HOME')):
            continue  # 命令，下方统一查
        if ' ' in value or '=' in value or value.startswith('/'):
            continue  # 路径示例 / 带参数的片段，不在此闸门
        if FILE_NAME.search(value):
            continue  # 文件名（clock.json 等），由「文件引用检查」或文档约定负责
        if ERR_CODE.match(value):
            checked['errors'] += 1
            if value not in error_codes:
                failures.append(f'错误码 `{value}` 在 packages/ 代码里找不到字面量')
        elif KEY_CAMEL.match(value) or KEY_DOTTED.match(value):
            checked['keys'] += 1
            head = value.split('.')[0]
            if value not in known_idents and head not in known_idents:
                failures.append(f'标识符 `{value}` 不是已知配置键/数据字段')
        elif KEY_SNAKE.match(value):
            checked['tools'] += 1
            if value not in tool_names and value not in DATA_FIELDS and value not in template_ids:
                failures.append(f'`{value}` 不是注册过的工具名，也不是已知数据字段/状态/岗位模板 id')

    # 2) 命令检查
    cli_tokens = dsh_cli_tokens() | set(CLI_ALLOWLIST)
    command_texts = doc_fence_blocks(text) + [
        span for span in doc_inline_spans(text)
        if span.strip().startswith(('node ', 'dsh ', 'npm '))
    ]
    for block in command_texts:
        for line in block.splitlines():
            stripped = line.strip()
            if stripped.startswith('#') or stripped == '':
                continue
            checked['commands'] += 1
            for match in re.finditer(r'node\s+(scripts/[\w./-]+\.mjs)', stripped):
                if not (REPO / match.group(1)).exists():
                    failures.append(f'命令引用了不存在的脚本 {match.group(1)}')
            if DSH_CMD.search(stripped):
                for flag in re.findall(r'--[a-z][a-z0-9-]*', stripped):
                    if flag not in cli_tokens:
                        failures.append(f'dsh 参数 `{flag}` 不在 dsh help 输出里（也未列入 CLI_ALLOWLIST）')
                for word in re.findall(r'\bdsh\b\s+(?:--profile\s+\S+\s+)?([a-z][a-z0-9-]*)', stripped):
                    if word not in cli_tokens and word not in ('-V',):
                        failures.append(f'dsh 子命令 `{word}` 不在 dsh help 输出里（也未列入 CLI_ALLOWLIST）')
            npm = re.match(r'npm\s+(?:run\s+)?([\w:-]+)', stripped)
            if npm is not None:
                pkg = json.loads((REPO / 'package.json').read_text(encoding='utf-8'))
                if npm.group(1) not in pkg.get('scripts', {}):
                    failures.append(f'npm 脚本 `{npm.group(1)}` 不在 package.json scripts 里')

    # 3) 文件引用检查（截图、脚本、样例文件）
    for span in doc_inline_spans(text) + [line.strip() for line in text.splitlines()]:
        for match in re.finditer(r'(?:docs/|scripts/)[\w./-]+\.(?:mjs|jsonl|json|md|png|yml)', span):
            checked['files'] += 1
            rel = match.group(0)
            if not (REPO / rel).exists():
                failures.append(f'文档引用了不存在的文件 {rel}')

    return {'ok': not failures, 'failures': failures, 'checked': checked}


def main() -> int:
    result = check()
    if '--json' in sys.argv:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        counts = result['checked']
        print(f"USER-GUIDE 一致性闸门：配置键/标识符 {counts['keys']}、工具名 {counts['tools']}、"
              f"错误码 {counts['errors']}、命令行 {counts['commands']}、文件引用 {counts['files']}")
        for failure in result['failures']:
            print(f'  ✗ {failure}')
        print('结果：' + ('PASS（文档与代码一致）' if result['ok'] else f"FAIL（{len(result['failures'])} 处漂移）"))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
