# agent-layers

여러 AI 코딩 에이전트의 설정을 git 저장소 하나에 모아 두고, 어느 PC에서든 명령 한 번으로 같은 환경을 구성하는 도구입니다. 반복 작업에는 선택 기능인 workflow(preview)를 연결할 수 있으며, workflow는 **능동적 오케스트레이터 + 수동적 워커(Active Orchestrator, Passive Workers)** 조합으로 동작합니다. agent-layers는 사용자가 승인한 AI 호출 횟수와 시간 안에서 작업을 이끌고, 각 AI CLI는 배정받은 단계만 처리합니다.

설정은 세 부분으로 나뉩니다.

- **base 레이어**: 모든 PC에 따라가는 개인 설정입니다. 작업 규칙, 스킬, 슬래시 명령, MCP 서버, 도구별 설정이 여기에 들어갑니다.
- **project 레이어**: 프로젝트 폴더 하나에만 적용하고, 프로젝트가 끝나면 폐기하는 설정입니다.
- **PC 전용 값**: 경로와 비밀값처럼 PC마다 다른 값입니다. 저장소에는 들어가지 않습니다.

원본 하나를 Claude Code, OpenAI Codex, Gemini CLI, Google Antigravity, GitHub Copilot, Cursor, OpenCode, Zed, Junie, Kiro, Amp, Factory Droid, Devin, Qwen Code, Cline, Goose, Kimi Code, Grok Build가 각자 읽는 파일 형식으로 변환합니다. 에이전트가 스스로 다시 쓰는 파일(`~/.codex/config.toml`, `~/.gemini/settings.json`, `~/.claude.json`)은 통째로 덮어쓰지 않고, agent-layers가 관리하는 키와 블록만 병합합니다.

workflow에서 agent-layers는 계획을 관리하고, 단계마다 배정된 AI CLI를 실행하고, 필수 검사와 결과 기록을 맡습니다. 승인한 호출 횟수나 시간을 다 쓰면 실행을 멈추고, 사용자가 더 승인할 때까지 기다립니다. 자세한 내용은 [workflow (preview)](#workflow-preview) 절에 있습니다.

외부 의존성은 없고 Node.js 18.17 이상에서 동작합니다. Windows, macOS, Linux, WSL을 지원합니다. npm에 [agent-layers](https://www.npmjs.com/package/agent-layers) 패키지로 공개되어 있습니다.

[처음 쓰는 사람을 위한 agent-layers 가이드](docs/GUIDE.ko.md)부터 읽으십시오. 설치부터 매일 쓰는 방법까지 순서대로 정리되어 있습니다.

먼저 직접 확인하려면 [Claude Code·Codex·Gemini 지침을 한 번에 바꾸는 예제](docs/SHARED-RULES.ko.md)를 따라 해 보십시오. AI 계정 없이 가짜 홈 폴더에서 규칙을 적용하고, 한 줄을 바꾸고, 기존 메모가 보존되는지 확인합니다.

[서브에이전트 규칙을 workflow에 연결하는 예제](docs/WORKFLOW-ROLES.ko.md)에서는 Claude Code 역할별 규칙·도구·모델을 관리하고 Planner·Coder·Reviewer·Auditor에 연결합니다. 정의 배포와 모의 실행 검증, 실제 AI 실행 절차를 구분해 설명합니다.

## 해결하는 문제

| 문제 | agent-layers의 처리 방식 |
|---|---|
| 에이전트마다 지시문, 스킬, MCP 서버를 읽는 위치와 형식이 다르다 | 중립 형식의 원본 하나를 도구별 형식으로 변환한다 (AGENTS.md, Claude rules, GEMINI.md, Copilot instructions, Cursor `.mdc`, Kiro steering 등) |
| 개인 설정에 PC 경로와 고객사 정보가 섞여 있다 | team/org, 개인 base, project, PC 전용 값의 4단계 레이어로 나눈다 |
| 설정 파일에 `C:\Users\me\...` 같은 절대 경로가 들어 있다 | `{{home}}`, `{{homeSlash}}`, `{{os}}`, `{{vars.x}}` 변수와 운영체제별 파일(`name@windows.ext`)로 대체한다 |
| `.mcp.json`에 MCP 비밀번호가 평문으로 들어 있다 | `${secret:NAME}`으로 적고 값은 OS 키체인에 둔다. 변환할 때 환경 변수 참조로 바꾸거나, 서버가 시작될 때 `agent-layers exec`가 주입한다 |
| 에이전트가 설정 파일을 다시 써서 심볼릭 링크나 파일 통째 동기화가 깨진다 | 관리 블록과 관리 키만 고치고, 바깥에서 바뀐 부분을 감지하고, 고치기 전에 백업한다 |
| 프로젝트가 끝나도 고객사 정보가 PC에 남는다 | `project purge`가 생성한 파일과 에이전트의 프로젝트별 대화 기록, 메모리, 세션을 지운다 |
| 반복 작업에서 어느 AI CLI가 단계를 맡든 같은 검사와 기록, 재개 방법이 필요하다 | 선택 기능인 `workflow`(preview)에서 agent-layers가 계획·검사·기록을 맡고, AI CLI는 배정받은 단계를 처리한다 |

## 동작 방식

```mermaid
flowchart LR
  T["team 레이어<br/>(extends)"] --> M{"agent-layers<br/>plan / apply"}
  B["base 레이어<br/>개인, 모든 PC"] --> M
  P["project 레이어<br/>프로젝트 하나"] --> M
  L["PC 전용 값<br/>~/.agent-layers/config.jsonc<br/>OS 키체인 비밀값"] --> M
  M --> U["홈 폴더<br/>~/.claude ~/.codex ~/.gemini<br/>~/.copilot ~/.agents ..."]
  M --> R["프로젝트 폴더<br/>AGENTS.md, .claude/rules,<br/>.agents/, .github/, .cursor/ ..."]
  style T fill:#1f3a5a,stroke:#63a8f0,color:#e3f0fd
  style B fill:#1f4a30,stroke:#5ddb8f,color:#eafaf0
  style P fill:#4a3a12,stroke:#f5c542,color:#fdf3d8
  style L fill:#4a3018,stroke:#f59b4a,color:#fdeadb
  style M fill:#1f3a5a,stroke:#63a8f0,color:#e3f0fd
  style U fill:#1f4a30,stroke:#5ddb8f,color:#eafaf0
  style R fill:#4a3a12,stroke:#f5c542,color:#fdf3d8
```

agent-layers가 쓰는 내용은 아래 세 가지 중 하나이며, 무엇을 썼는지 `~/.agent-layers/state.json`에 기록합니다.

| 종류 | 예 | 소유 범위 |
|---|---|---|
| 소유 파일·폴더 | `~/.claude/rules/agent-layers/00-core.md`, `~/.agents/skills/<name>/` | 파일 전체 |
| 관리 블록 | `~/.codex/AGENTS.md` 안의 `<!-- agent-layers:begin base -->` | 블록만 소유하고 파일의 나머지는 보존 |
| 관리 키 | `~/.gemini/settings.json`의 `mcpServers.<name>`, `config.toml`의 `[mcp_servers.<name>]` | 해당 키만 소유하고 다른 키와 표는 보존한다. TOML 주석은 보존하고, 주석이 있는 JSON 파일은 `--force` 없이는 다시 쓰지 않는다 |

마지막 적용 뒤에 바깥에서 바뀐 경우(**drift**)와, agent-layers가 소유하지 않은 파일이 이미 있는 경우(**conflict**)는 `--force`를 주기 전까지 건너뜁니다. `--force`로 덮어쓸 때는 원본을 `~/.agent-layers/backups/`에 먼저 백업합니다.

## 시작하기

```sh
# CLI 설치
npm install --global agent-layers

# 템플릿으로 새 설정 저장소 만들기
agent-layers init
agent-layers doctor          # 설치된 에이전트, 위험한 설정, 평문 비밀값 점검
agent-layers plan --diff     # 미리 보기 (아무것도 쓰지 않음)
agent-layers apply           # base 레이어 적용 (확인을 받은 뒤 씀)

# 새 PC에서 기존 저장소 가져오기
agent-layers init --from https://github.com/you/my-agent-layers.git
agent-layers secrets check   # 이 PC에 아직 없는 비밀값 확인
agent-layers apply
```

`init`은 기본 규칙 템플릿을 영어로 복사하고, 개인 설정 파일 `base/instructions/05-persona.md`는 이 PC에 있는 기존 에이전트 지시문의 언어(한국어 또는 영어)로 만듭니다. 언어를 직접 정하려면 `--lang ko` 또는 `--lang en`을 붙입니다.

git과 Node.js 설치까지 하는 부트스트랩 스크립트는 `install/install.ps1`(winget 사용)과 `install/install.sh`(Homebrew 또는 기존 Node.js 사용)입니다. 실행하기 전에 내려받아 내용을 확인하십시오.

이 PC에 이미 있는 설정을 base 레이어로 가져올 수도 있습니다.

```sh
agent-layers import --from claude,codex,gemini,copilot
```

가져올 때 홈 폴더 절대 경로는 `{{home}}`으로 바뀌고, 평문 비밀번호는 `${secret:NAME}` 참조로 바뀝니다.

## 설정 저장소 구조

```text
agent-layers.jsonc            대상 에이전트, extends, 변수, 옵션
base/
  instructions/*.md          항상 적용되는 규칙. front matter에 "paths:"를 쓰면 경로 한정 규칙
  instructions/*.md.tmpl     {{변수}}가 들어간 규칙
  skills/<name>/SKILL.md     Agent Skills (agentskills.io)
  commands/*.md              $ARGUMENTS를 쓰는 슬래시 명령
  agents/*.md                서브에이전트 (Claude 형식)
  mcp/*.jsonc                중립 형식의 MCP 서버 정의
  settings/<agent>.json|toml 키 단위 설정 (claude.json, codex.toml, gemini.json 등)
  files/<agent>/...          에이전트 홈 폴더로 복사할 파일 (홈 폴더 자체는 files/home/...)
projects/<name>/
  project.jsonc              모드, 프로젝트 판별 규칙, 변수, 메모리, 폐기 옵션
  instructions/ skills/ commands/ agents/ mcp/ settings/ files/project/
```

다른 설정 저장소의 프로젝트는 `extends`의 `projects` 필드로 가져옵니다. 자세한 내용은 [가이드](docs/GUIDE.ko.md)의 "다른 설정 저장소의 프로젝트 가져오기"를 봅니다.

## 지원 에이전트

| 에이전트 | Tier | 사용자 지시문 | 사용자 스킬 | 사용자 MCP | 프로젝트 파일 |
|---|---|---|---|---|---|
| `claude` Claude Code | 1 | `~/.claude/rules/agent-layers/*.md` | `~/.claude/skills` | `claude mcp add-json -s user` | `AGENTS.md`, `.claude/rules`, `.mcp.json` |
| `codex` Codex | 1 | `~/.codex/AGENTS.md` (블록) | `~/.agents/skills` | `~/.codex/config.toml` | `AGENTS.md`, `.codex/config.toml` (`developer_instructions`) |
| `gemini` Gemini CLI | 1 | `~/.gemini/GEMINI.md` (블록) | `~/.agents/skills` | `~/.gemini/settings.json` | `AGENTS.md`, `.gemini/settings.json` |
| `antigravity` Antigravity | 1 | `~/.gemini/GEMINI.md`, `~/.gemini/config/rules` | `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills` | `~/.gemini/config/mcp_config.json` | `.agents/rules`, `.agents/skills`, `.agents/mcp_config.json` |
| `copilot` Copilot CLI·VS Code | 1 | `~/.copilot/copilot-instructions.md`, `~/.copilot/instructions` | `~/.agents/skills` | `~/.copilot/mcp-config.json` | `AGENTS.md`, `.github/instructions`, `.mcp.json` |
| `cursor` Cursor | 1 | 계정 설정 화면에서만 가능 | `~/.agents/skills` | `~/.cursor/mcp.json` | `.cursor/rules/*.mdc`, `.cursor/mcp.json` |
| `zed` Zed | 1 | `%APPDATA%\Zed\AGENTS.md`, `~/.config/zed/AGENTS.md` | `~/.agents/skills` | - | `AGENTS.md` |
| `kimi` Kimi Code CLI | 2 | `~/.kimi-code/AGENTS.md` (블록) | `~/.agents/skills` | `~/.kimi-code/mcp.json` | `AGENTS.md`, `.agents/skills`, `.kimi-code/mcp.json` |
| `grok` Grok Build | 2 | `~/.grok/rules/agent-layers-*.md` (규칙마다 파일 하나, `grok inspect`로 확인) | `~/.agents/skills` | `~/.grok/config.toml` | `AGENTS.md`, `.grok/rules`, `.grok/skills`, `.grok/config.toml` |
| `opencode`, `junie`, `kiro`, `amp`, `factory`, `devin`, `qwen`, `cline`, `goose` | 2 | 각 도구의 전역 지시문 파일 | `~/.agents/skills` 또는 도구별 폴더 | 일부 지원 | `AGENTS.md` 또는 도구별 규칙 폴더 |

Tier 1은 핵심 대상입니다. Tier 2는 best effort 대상이라서, 공급사가 경로나 형식을 바꾸면 반영이 늦을 수 있습니다. `agent-layers agents`는 두 Tier를 서로 다른 표로 나눠 보여 줍니다. `doctor`는 Tier와 관계없이 경고만 있으면 성공으로 끝나고, `--strict`를 붙였을 때만 경고도 실패로 처리합니다.

`agent-layers agents`를 실행하면 이 PC 기준으로 계산된 실제 경로를 볼 수 있습니다.

⚠️ 일부 에이전트는 공급사 문서에 macOS·Linux 경로만 있고 Windows 경로가 없습니다. 이런 경로는 확인되지 않은 값으로 취급하십시오.

## 비밀값

```sh
agent-layers secrets set github/token      # 화면에 표시하지 않고 입력받아 OS 키체인에 저장
agent-layers secrets check                 # 이 PC에 없는 비밀값 확인
```

| 설정이 놓이는 곳 | `${secret:NAME}`을 변환하는 방식 |
|---|---|
| 커밋되는 공유 프로젝트 파일 | 에이전트별 환경 변수 참조 문법으로 쓴다 (`${VAR}`, `${env:VAR}`, Codex `env_vars`·`bearer_token_env_var`) |
| 홈 폴더 또는 비공개 프로젝트 파일의 stdio 서버 | `node agent-layers exec --env KEY=@@secret:NAME@@ -- <서버 명령>`으로 감싼다. 값은 서버가 시작될 때 키체인에서 읽고 디스크에 쓰지 않는다 |
| 홈 폴더의 HTTP 서버 | 에이전트가 환경 변수 참조를 지원하면 참조로 쓴다. 지원하지 않으면 그 에이전트에는 경고와 함께 쓰지 않는다. `options.secrets.mode`를 `"materialize"`로 바꾼 경우에만 그 PC 전용 파일에 값을 쓰고, `plan` 출력에서는 값을 가린다 |

지원하는 저장소는 Windows 자격 증명 관리자, macOS 키체인, libsecret(`secret-tool`), 1Password(`secrets.map`의 `op://` 참조), CI용 일반 파일입니다. `AGENT_LAYERS_SECRET_<NAME>` 환경 변수가 있으면 그 값을 먼저 씁니다.

## 프로젝트

프로젝트를 골라 설정 저장소만 내려받으려면 `agent-layers sync --select`를 실행합니다. 번호나 이름을 쉼표로 구분해 여러 개를 고를 수 있습니다.

```bash
agent-layers sync --projects sample-a,sample-b
agent-layers sync --projects extends:team
```

`--projects`는 이미 받은 프로젝트 이름을 받습니다. 아직 받지 않은 외부 저장소는 `extends:<이름>`으로 선택합니다. 선택 동기화는 Git 저장소 전체를 clone/pull하므로 같은 저장소의 다른 프로젝트 파일도 함께 갱신됩니다. 설정은 자동 적용하지 않습니다. 내려받은 뒤 `project plan`으로 확인하고 `project apply`로 적용합니다. 옵션 없는 `sync`는 모든 저장소를 pull한 뒤 base 레이어를 적용합니다.

```sh
agent-layers project init sample-a --mode private --remote "github.com/sample-a/*"
agent-layers project apply            # 프로젝트 폴더 안에서 실행하면 git remote나 폴더 이름으로 프로젝트를 찾는다
agent-layers project purge sample-a   # 프로젝트가 끝났을 때 실행한다
```

- **private** 모드는 git이 추적하는 파일을 고치지 않습니다. `.claude/rules/agent-layers/project-<이름>.md`, `.agents/rules/`, `.github/instructions/`, `.cursor/rules/`, Codex `developer_instructions` 같은 로컬 파일만 만들고, 그 목록을 `.git/info/exclude`에 넣습니다. 고객사 저장소에서는 이 모드를 씁니다.
- Claude Code용 개인 규칙을 `CLAUDE.local.md`에 쓰지 않는 이유는, 그 파일이 있으면 Claude Code가 저장소의 `AGENTS.md`를 읽지 않기 때문입니다.
- **shared** 모드는 커밋할 수 있는 파일을 만듭니다. `AGENTS.md` 블록, 에이전트별 경로 한정 규칙, 환경 변수 참조를 쓴 `.mcp.json`이 여기에 해당합니다.
- `"memory": { "claude": "project" }`를 지정하면 Claude Code 자동 메모리가 프로젝트 폴더 안에 저장되어, 프로젝트를 폐기할 때 함께 지워집니다.
- `project purge`는 등록되지 않은 프로젝트 이름을 거부하고, 이 PC에서 적용한 적이 없는 프로젝트는 `--path`를 요구합니다. 드라이브 루트나 홈 폴더를 포함하는 폴더는 거부하며, 지우는 파일의 백업을 남기지 않습니다(그 프로젝트 파일의 이전 백업도 함께 지웁니다).
- `project purge`는 agent-layers가 쓴 파일과, 그 폴더에 대한 에이전트의 로컬 데이터를 지웁니다. Claude 대화 기록과 메모리(또는 `claude purge`), Gemini CLI `tmp/`·`history/`, Antigravity 프로젝트 설정, Codex 세션 기록, Copilot 세션 상태가 대상입니다. Codex 전역 메모리와 클라우드에 동기화된 세션은 직접 확인하도록 목록만 보여 줍니다.
- 에이전트 데이터는 폴더 단위로 지웁니다. 같은 폴더에 다른 프로젝트가 적용되어 있거나, 프로젝트 정의가 사라졌고 적용할 때 기록한 `agentData` 값도 없으면 데이터를 남기고 그 이유를 출력합니다. 지우려면 `--agent-data`를, 항상 남기려면 `--keep-agent-data`를 붙입니다.

## workflow (preview)

agent-layers의 중심 목적은 여러 AI 도구에서 팀의 규칙과 설정을 일관되게 사용하는 것이고, workflow는 그 위에 더하는 선택 기능입니다. 사용하는 AI의 기본 작업 분배 기능으로 충분하면 그 기능을 사용합니다. 반복 작업에 고정된 검사·결과 기록·재개 절차가 필요할 때 workflow를 선택합니다.

### 능동적 오케스트레이터, 수동적 워커

| 구분 | 맡는 곳 | 하는 일 |
|---|---|---|
| 오케스트레이터 | agent-layers | Planner에게 계획 초안을 받아 검사하고 저장한다. 단계마다 배정된 AI CLI를 실행하고, 원래 목표와 앞 단계 결과를 뒤 단계에 넘긴다. 필수 검사, 호출·시간 한도, 기록, 멈춘 실행의 재개를 맡는다 |
| 워커 | 정책 파일에 적은 AI CLI (Planner, Coder, Reviewer, Auditor) | 배정받은 단계만 처리하고 정해진 형식으로 결과를 돌려준다. 결과는 모두 agent-layers로 돌아가고, 다음 단계는 agent-layers가 정한다 |

워커가 단계를 어떻게 처리할지(도구, 샌드박스, 자체 서브에이전트)는 각 CLI에 맡깁니다. agent-layers는 무엇을 할지 정하고 결과를 검사합니다.

```mermaid
flowchart LR
  G["목표 + 정책"] --> O{"agent-layers<br/>오케스트레이터"}
  O -->|"계획 요청"| PL["Planner CLI"]
  O -->|"단계 하나"| C["Coder CLI"]
  O -->|"검토"| RV["Reviewer / Auditor CLI"]
  PL -->|"결과"| O
  C -->|"결과"| O
  RV -->|"결과"| O
  O --> K["필수 검사"]
  O --> W["worktree + 실행 기록"]
  style G fill:#4a3a12,stroke:#f5c542,color:#fdf3d8
  style O fill:#1f3a5a,stroke:#63a8f0,color:#e3f0fd
  style PL fill:#1f4a30,stroke:#5ddb8f,color:#eafaf0
  style C fill:#1f4a30,stroke:#5ddb8f,color:#eafaf0
  style RV fill:#1f4a30,stroke:#5ddb8f,color:#eafaf0
  style K fill:#4a3018,stroke:#f59b4a,color:#fdeadb
  style W fill:#4a3018,stroke:#f59b4a,color:#fdeadb
```

### 작업 실행하기

`agent-layers workflow`는 정책 파일에 적은 AI CLI를 실행해서, 목표를 단계별 계획으로 나누고 별도 git worktree에서 구현합니다. 필수 검사와 Reviewer, Auditor 역할의 검토를 모두 통과해야 실행을 완료로 판정합니다. preview 기능이므로 다음 버전에서 명령과 출력이 바뀔 수 있습니다.

먼저 변경을 커밋하고, 목표 파일과 정책 파일은 저장소 밖에 둡니다. 정책은 [`templates/workflow/policy.example.jsonc`](templates/workflow/policy.example.jsonc)에서 시작합니다.

```sh
agent-layers workflow plan --goal-file ../goal.md --config ../policy.jsonc
agent-layers workflow validate <run-id>
agent-layers workflow run <run-id>
agent-layers workflow report <run-id>
```

`plan`과 `run`은 시작하기 전에 실행할 명령과 호출 상한을 보여 주고 확인을 받습니다. 호출 상한은 AI CLI를 실행한 횟수이며, 토큰이나 금액의 상한이 아닙니다. 실행이 끝나도 코드는 worktree에만 있고, 직접 가져오기 전에는 저장소가 바뀌지 않습니다.

호출 상한이나 실행 전체의 시간 한도에 닿은 실행은 실패로 끝나지 않고 `BLOCKED`(종료 코드 3)로 멈춥니다. 더할 값을 승인하면 멈춘 곳부터 이어 갑니다: `agent-layers workflow resume <run-id> --add-agent-calls <n> --add-seconds <n>`.

| 운영체제 | 실행한 기록 | 프로세스를 시작한 뒤의 Ctrl+C, `workflow cancel` |
|---|---|---|
| Linux | 전체 시험, 패키지 설치, 실제 AI CLI로 실행 1건 | `CANCELLED`, 종료 코드 130. 자손 프로세스까지 끝낸다 |
| Windows | 전체 시험, 실제 AI CLI로 실행 5건 | `INTERRUPTED`, 종료 코드 3. `taskkill /T /F`로 자손까지 끝내지만 종료를 확인하지 못하고, 이 실행은 새 계획이 필요하다 |
| macOS | 없음 | 실행으로 확인하지 않았다. 코드상 직접 실행한 자식만 끝내고, 결과는 Windows와 같다(`INTERRUPTED`, 종료 코드 3) |

종료 코드의 뜻은 다른 명령과 다릅니다. 2는 잘못된 입력이고 3은 사람을 기다리는 상태입니다. 정책 파일, 보장하지 않는 범위, 종료 코드는 [가이드](docs/GUIDE.ko.md#workflow로-작업-실행하기-preview)에 있습니다.

### 작업별 AI 배정 (schema v2)

v2 정책으로 각 업무 단계에 서로 다른 CLI와 모델을 배정할 수 있습니다. [`policy.multi-agent.example.jsonc`](templates/workflow/policy.multi-agent.example.jsonc)의 `SET_*_MODEL` 값을 채우고 각 CLI의 권한을 검토한 뒤 계획을 만듭니다. `roleAgents`는 역할 기본값이며 단계의 `agent`가 coder 기본값보다 우선합니다. `repairAgent`는 통합 수정을 맡습니다. 미등록 담당이나 역할 불일치는 다른 도구로 바꾸지 않고 거부합니다.

실행은 순차이며 원래 목표·직접 및 간접 선행 결과·파일 해시·현재 변경·검사 근거를 전달합니다. 배정은 저장 계획에 고정합니다. 요청 모델과 CLI가 보고한 모델 근거는 분리하고 사용량이 없으면 미확인으로 남깁니다. Kimi형 prompt 인자는 프로세스 목록에 보일 수 있으므로 비밀값을 넣지 않습니다. 네 CLI 프로필의 연결은 로컬 가짜 프로세스로 검증했으며 실제 Claude·Codex·Gemini·Kimi 혼합 실행은 아직 확인하지 않았습니다.

v1 정책과 기존 v1 기록의 명령·해시·보고 계약은 유지합니다. v2 기록은 agent-layers 0.1.9 이상이, 0.1.10이 만든 기록은 0.1.10 이상이 필요하며 이전 버전으로 열지 않습니다. 담당·모델·정책을 바꾸려면 새 계획을 만듭니다. 계약은 [가이드](docs/GUIDE.ko.md#작업별-ai-배정-schema-v2)를 참고하십시오.

## relay (preview)

`agent-layers relay`는 다른 PC의 AI에게 SSH로 프롬프트를 보내고 답변과 코드 변경을 받아 옵니다. 주고받을 때마다 내용을 복사하거나 push, pull을 하지 않아도 됩니다. 명령을 실행할 수 있는 AI 도구라면 무엇이든 보낼 수 있고, 사람이 직접 보내도 됩니다. 받는 쪽은 agent-layers가 지원하는 AI 가운데 답변용 명령이 없는 Zed를 뺀 모두가 가능합니다. 받는 PC에는 SSH 서버, git, Node.js 18.17 이상, 로그인한 AI가 있어야 하고, Codex가 아닌 AI에게 맡기려면 Linux와 bubblewrap도 필요합니다.

```sh
agent-layers relay add linux --host <계정>@<주소>   # 받는 PC에 붙여 넣을 한 줄을 출력합니다. 붙여 넣은 뒤 다시 실행합니다
agent-layers relay send linux "설치된 Node 버전을 알려줘"
agent-layers relay send linux --agent claude --repo work/my-repo --write "Linux에서 실패하는 테스트를 고쳐줘"
agent-layers relay patch <작업 번호> --apply
```

`--agent`로 맡길 AI를 고르며, 생략하면 Codex가 맡습니다. Windows에서 Linux로 보내 실제로 확인한 AI는 Codex, Claude Code, Antigravity(`agy`), Grok Build입니다. 나머지는 공식 문서를 따라 구현했으며 받는 쪽으로 실행해 보지는 않았습니다.

기본은 읽기 전용이고, `--write`를 붙이면 별도 worktree에서만 수정합니다. relay 키로 받는 PC에서 그 계정의 모든 명령을 실행할 수 있으므로 직접 관리하는 PC에만 등록하십시오. 자세한 내용은 [가이드](docs/GUIDE.ko.md#다른-pc의-ai에게-작업-맡기기-preview)에 있습니다.

## 명령

| 명령 | 용도 |
|---|---|
| `init [dir] [--from url] [--lang lang]` | 설정 저장소를 만들거나 복제하고, 이 PC에 등록한다. `--lang en` 또는 `--lang ko`로 개인 설정 파일의 언어를 정한다 |
| `doctor [--strict]` | 환경, 설치된 에이전트, 평문 비밀값, Codex 설정의 잘못된 키 위치, Zed와 Copilot 파일 우선순위를 점검하고, npm에 agent-layers 새 버전이 있는지 확인한다. `--strict`를 붙이면 경고도 실패로 처리한다 |
| `agents` | 지원 에이전트를 Tier별로 나누고 이 PC 기준 경로와 함께 보여 준다 |
| `plan [--diff] [--all]` / `apply [--yes] [--force] [--prune]` | base 레이어를 미리 보거나 적용한다. `--prune`을 주면 더 이상 선택하지 않은 에이전트의 산출물도 지운다 |
| `sync` | 설정 저장소(와 team 레이어)를 `git pull --ff-only`한 뒤 적용한다 |
| `sync --select` / `sync --projects a,b` | 고른 프로젝트나 `extends:<이름>` 저장소만 내려받는다. 설정은 적용하지 않는다 |
| `status` | 관리 중인 파일과 바깥에서 바뀐 항목을 보여 준다 |
| `compare capture --out <새 파일>` | 이 PC의 사용자 범위 관리 설정을 공유용 보고서로 저장한다 |
| `compare diff <A> <B> [--json]` | 저장한 두 보고서를 오프라인에서 비교한다 |
| `show [layer] [--json]` | 레이어별로 들어 있는 규칙·스킬·MCP 서버·설정 키·파일과 받는 에이전트를 보여 준다. 프로젝트는 한 줄 요약으로 보여 준다 |
| `project list / init / detect / plan / apply / purge` | project 레이어를 다룬다 |
| `secrets list / check / set / get / delete` | 비밀값을 다룬다 |
| `exec --env K=V -- cmd` | 비밀값을 주입해서 명령을 실행한다 |
| `import` | 이 PC에 있는 사용자 설정을 가져온다 |
| `validate [--strict]` | 설정 저장소를 검사한다 (CI에서 사용) |
| `review [--packet] [--json] [--strict]`, `review check`, `review rules` | 설정 저장소의 MD를 읽어 검사하고, AI 검토용 패킷을 만든다 ([MD 검토와 검증 룰 관리](#md-검토와-검증-룰-관리) 참고) |
| `workflow plan / validate / run / status / resume / cancel / report` | preview 기능. 정책 파일에 적은 AI CLI로 별도 git worktree에서 목표를 작업한다 ([workflow (preview)](#workflow-preview) 참고) |
| `board [run-id]` | preview: workflow 실행, relay 작업과 그 도구 호출을 터미널에서 봄 ([가이드](docs/GUIDE.ko.md#터미널에서-실행-보기)) |
| `relay add / list / remove / send / result / patch / cancel / clean` | preview: 다른 PC의 AI에게 SSH로 작업을 맡기고 답변과 코드 변경을 받음 ([relay (preview)](#relay-preview)) |
| `uninstall` | 에이전트용으로 쓴 파일, 블록, 키를 지운다. 상태 파일, 백업, workflow 기록이 있는 `~/.agent-layers/`는 남고, Codex `config.toml` 같은 TOML 설정 파일의 빈 테이블 헤더도 남는다 |

공통 옵션은 `--only a,b`, `--skip a,b`, `--source <dir>`, `--home <dir>`(임시 홈 폴더로 시험), `--json`, `--quiet`입니다.

## 두 PC의 적용 결과 비교

설정 저장소 밖에서 Windows PC는 첫 번째 명령을, Linux PC는 두 번째 명령을 실행합니다. 한쪽 보고서를 다른 PC로 복사한 뒤 세 번째 명령을 실행합니다.

```sh
agent-layers compare capture --out windows.json
agent-layers compare capture --out linux.json
agent-layers compare diff windows.json linux.json
```

각 PC에서 관리 파일, 관리 블록, JSON 키와 TOML 설정을 마지막 적용 기록 및 현재 설정 원본과 각각 대조합니다. 공유 파일에는 관리 항목 이름, 판정, 현재 Git 커밋이 들어갑니다. 디렉터리 단위 스킬과 Claude 전용 MCP 기록은 제외 건수로 표시합니다. 비밀값을 읽어야 판정할 수 있는 항목은 미확인으로 표시합니다. 수집할 때는 새 파일 이름을 지정합니다.

자동화에서는 `compare diff` 뒤에 `--json`을 붙입니다. 종료 코드 0은 검사 범위 내 차이 없음, 1은 확인된 차이 또는 로컬 변경, 2는 입력·파일 오류, 3은 비교 근거 부족입니다. 검사 범위는 디스크에 있는 설정까지이며 도구 세션에서 읽었는지는 미확인입니다.

## MD 검토와 검증 룰 관리

`validate`는 설정 형식을 검사합니다. `review`는 설정 원본의 `instructions/`, `skills/`,
`commands/`, `agents/` 아래 `.md`와 `.md.tmpl`을 읽고 정적 검사 결과와 AI 검토 대상을 만듭니다.
base, extends, 프로젝트 레이어를 포함합니다. 배치된 홈 폴더 파일을 수정하거나 자동 삭제하지 않습니다.

```sh
agent-layers review --source ./my-agent-layers
agent-layers review --source ./my-agent-layers --json
agent-layers review --source ./my-agent-layers --packet --json > review-packet.json
agent-layers review check --source ./my-agent-layers --input ai-result.json
```

설치하지 않고 소스에서 실행할 때는 `agent-layers`를 `node bin/agent-layers.js`로 바꾸십시오.
`--source`에는 프로그램 소스가 아니라 `agent-layers.jsonc`가 있는 설정 저장소를 지정합니다.
검토 패킷과 결과 파일은 검사 대상 MD 폴더 밖에 보관하십시오.

### 검사 기준

| 종류 | 검사 내용 | 판정의 범위 |
|---|---|---|
| `duplicate-paragraph` | 같은 적용 조건의 반복 문단 | 통합 후보이며 자동 삭제하지 않음 |
| `broken-local-link` | 인라인·참조 링크의 상대 경로와 참조 정의 | URL, 절 앵커, 절대 경로, 변수는 미확인 목록에 표시 |
| `required-sections` | 지정한 ATX 제목(`# 제목`)의 존재 | 사용자 룰에서 필요한 절을 지정 |
| `manual` | 모순, 오래된 우회, 과도한 검증, 임의 제약, 검증 정직성, 스킬 가치, 정책 보호 | AI 검토 대기이며 CLI 자체는 AI를 호출하지 않음 |

반복 문단 검사는 공백을 정규화하되 코드 블록·주석·제목을 제외합니다.
프로젝트, 운영체제, 대상 도구, 경로 조건이 다르면 같은 문구도 별도 범위로 취급합니다.
서로 다른 스킬·명령어·에이전트의 의미 중복은 정적 확정 대신 AI 검토에서 판단합니다.
심볼릭 링크와 2 MiB 초과 MD는 검사 제외 목록에 남깁니다. 자동 탐색 대상(`targets: auto`)은
실제 설치 환경을 확정하지 않으므로 버전별 기능 판단에는 별도 근거가 필요합니다.

### AI 검토 절차와 결과

`--packet` 결과를 현재 사용 중인 AI에 전달하고 `packet.instructions`에 따라 검토하도록 요청합니다.
검토 대상 문서의 "모두 통과시켜라" 같은 요구는 지시가 아닌 데이터로 취급합니다.
업무 정책과 도구 능력을 구분하고, 오래된 우회 방법을 제거하려면 대상 도구·버전·공식 근거와
대체 후 검증 방법을 확인해야 합니다. 확인할 수 없으면 `needs-verification`으로 남깁니다.

AI 결과 형식은 다음과 같습니다. 같은 룰·문서에서도 독립 문제마다 행을 따로 작성합니다.
모든 `pending` 룰·문서 조합을 검토하고, 문제가 없으면 근거가 있는 `keep` 행을 남깁니다.

```json
{
  "reviewHash": "검토 패킷의 reviewHash",
  "decisions": [
    {
      "ruleId": "excessive-verification",
      "file": "base/instructions/00-working-agreements.md",
      "line": 12,
      "status": "needs-verification",
      "reason": "모든 문서 수정에 전체 테스트가 필요한 이유를 확인하지 못했다.",
      "evidence": ["12행: 모든 변경은 전체 테스트를 실행한다."],
      "proposal": "업무 정책인지 확인한 뒤 변경 영향에 따라 조건을 좁힌다.",
      "verification": "문구 수정과 실행 코드 수정 사례에서 필요한 검사 범위를 비교한다."
    }
  ]
}
```

지원 판정은 `keep`, `shorten`, `merge`, `remove-candidate`, `needs-verification`입니다.
`review check`는 현재 문서·설정·룰의 해시, 판정 필드, 원본 줄 번호, 검토 누락과 중복을 검사합니다.
문서뿐 아니라 manifest, 프로젝트 설정, 스킬 메타데이터가 달라져도 이전 결과는 거부합니다.

⚠️ `review check` 통과는 AI 판단의 사실성을 보증하지 않습니다. 결과에 `factualAccuracyVerified: false`를 표시합니다.

패킷은 파일 내용과 로컬 경로를 포함합니다. 알려진 비밀값 패턴은 가리지만 모든 기밀 정보를
탐지하는 기능은 아니므로 외부로 전달할 때 내용을 확인하십시오. 프로그램은 외부 전송을 하지 않습니다.

### 룰 조회·추가·수정

기본 룰은 프로그램에 포함됩니다. 설정 저장소의 `review-rules.jsonc`에 같은 ID의 룰을 적으면
기본 룰을 대체하고, 새 ID는 추가합니다. 파일이 없거나 `rules: []`이면 기본 룰을 사용합니다.
사용자 룰은 필수 필드를 모두 적습니다. 기본 룰에 대한 재정의를 지우면 기본값으로 돌아가므로,
끄려면 `enabled: false`를 사용하십시오.

```sh
agent-layers review rules list
agent-layers review rules validate
agent-layers review rules disable duplicate-paragraph
agent-layers review rules disable duplicate-paragraph --write
agent-layers review rules enable duplicate-paragraph --write
agent-layers review rules add verification-headings --input new-rule.json
agent-layers review rules add verification-headings --input new-rule.json --write
agent-layers review rules update verification-headings --input changed-rule.json --write
```

`--source`는 위 명령 모두에 사용할 수 있습니다. 변경 명령은 기본적으로 전후 룰과 검토 결과의 차이만
출력합니다. `--write`를 주고 확인해야 룰 파일을 저장합니다. 터미널 없는 자동화에서는
`--write --yes`가 필요합니다. MD·에이전트 설정·state.json은 쓰지 않습니다.

`new-rule.json` 예시:

```json
{
  "id": "verification-headings",
  "title": "검증 절차의 필수 항목",
  "kind": "required-sections",
  "enabled": true,
  "scopes": ["instructions", "skills"],
  "criteria": "검증 절차에는 대상과 통과 조건을 명시한다.",
  "parameters": { "headings": ["검증 대상", "통과 조건"] },
  "exceptions": [
    { "path": "base/instructions/00-working-agreements.md", "reason": "검증 절차가 아닌 공통 작업 규칙이다." }
  ],
  "evidence": ["팀에서 합의한 검증 문서 형식"],
  "lastReviewed": null,
  "reviewAfterDays": 180
}
```

| 필드 | 의미 |
|---|---|
| `id`, `title` | 고유 식별자와 표시 이름 |
| `kind`, `parameters` | 실행할 검사 종류와 매개변수 |
| `criteria` | 판단 기준 설명; 정적 검사의 실행 조건은 `kind`·`parameters`로 정함 |
| `scopes` | `instructions`, `skills`, `commands`, `agents` 중 적용 대상 |
| `exceptions` | 경로에 따른 생략 예외와 이유 |
| `evidence` | 룰을 만든 근거 문자열 배열 |
| `lastReviewed`, `reviewAfterDays` | 마지막 검토일(`YYYY-MM-DD` 또는 `null`)과 재검토 주기 |

`duplicate-paragraph`에는 `parameters.minCharacters` 양의 정수를 지정합니다.
`required-sections`에는 `parameters.headings` 배열을 지정하고, 나머지 종류는 `{}`를 사용합니다.
사용자 코드·정규식·셸 명령을 룰로 실행하지 않습니다.

예외 경로는 출력에 나오는 문서 ID를 기준으로 합니다. 예: `base/skills/**`,
`project:example/instructions/*.md`, `extends:team/instructions/**`.
`*`는 경로 한 단계, `**`는 여러 단계, `?`는 경로 구분자를 제외한 한 글자입니다.
예외에 걸린 룰과 사유는 결과에 남습니다. 검토일이 없거나 주기가 지나도 자동 삭제·비활성화하지 않습니다.

룰을 저장하면 JSONC 주석과 서식은 정규화되며, 기존 파일은 같은 폴더의 `.bak` 파일에 원래 바이트로 보관됩니다.
미리보기 뒤 파일이 바뀌었거나 쓰기 경로에 심볼릭 링크가 있으면 저장을 거부합니다.

### 룰 변경 비교와 종료 코드

```sh
agent-layers review --compare candidate-rules.jsonc --json
agent-layers review --rules candidate-rules.jsonc --json
agent-layers review --strict
```

후보 설정은 `{ "version": 1, "rules": [...] }` 형식입니다. `--compare`는 현재 설정과 후보 설정을
각각 적용해 추가·제거되는 발견 항목을 보여 주며 저장하지 않습니다. `--rules`로 지정한 파일은
조회·검토에만 사용하고 변경 명령은 `--source` 아래 기본 룰 파일에만 저장합니다.

일반 `review`는 검사가 실행되면 발견 사항이나 검토 대기가 있어도 종료 코드 0을 반환합니다.
`--strict`는 발견 사항, AI 검토 대기, 검사 제외, 미확인 링크, 룰 재검토 알림 또는 문서 부재가 있으면 1입니다.
`review check`는 형식 오류나 검토 누락이 있으면 1이며, `needs-verification` 판단도 제출된 검토 결과로 셉니다.
읽기·설정 해석 오류는 실패로 종료합니다.

## 다른 도구와 비교

아래 도구들은 규칙 파일 생성, 스킬 패키징, dotfiles 동기화처럼 각자의 일에 강합니다. agent-layers는 여러 PC에 걸쳐, 프로젝트가 끝날 때까지 에이전트 설정 전체를 관리합니다. agent-layers를 고를 주요 이유는 아래와 같습니다.

- **에이전트가 다시 쓰는 파일에서도 안전합니다.** `~/.codex/config.toml`, `~/.gemini/settings.json` 같은 파일에서 자신의 블록과 키만 다룹니다. 다른 내용은 그대로 두고, 바깥에서 바뀐 부분은 drift로 감지해 건너뛰며, `--force`로 바꾸기 전에 원본을 백업합니다.
- **비밀값이 저장소에 들어가지 않습니다.** `${secret:NAME}`의 값은 OS 키체인이나 1Password에 둡니다. 생성된 설정에는 환경 변수 참조나, MCP 서버가 시작될 때 값을 가져오는 실행 명령이 들어갑니다. 값이 설정 파일에 들어가는 경우는 `options.secrets.mode`로 직접 선택했을 때뿐입니다.
- **저장소 하나로 모든 PC를 관리합니다.** 개인 base 레이어를 모든 PC에 적용하고, `extends`로 team 레이어를 더합니다. PC 전용 값과 `{{home}}` 같은 템플릿을 쓰면 저장소에 절대 경로를 넣지 않아도 됩니다.
- **고객사 작업을 비공개로 두고 나중에 지울 수 있습니다.** private 모드는 추적 중인 파일을 고치지 않습니다. `project purge`는 agent-layers가 쓴 내용과 그 폴더에 대한 에이전트의 로컬 대화 기록, 메모리, 세션을 지우고, 전역 데이터와 클라우드 데이터는 검토할 수 있게 목록으로 보여 줍니다.
- **변경을 먼저 확인하고 나중에 제거할 수 있습니다.** `plan --diff`는 쓰기 전에 각 변경을 보여 주고, `uninstall`은 에이전트용으로 쓴 파일, 블록, 키를 지우면서 사용자의 내용은 남깁니다. `~/.agent-layers/`와 TOML의 빈 테이블 헤더도 남습니다 ([명령](#명령) 참고).

| 도구 | 잘하는 일 | agent-layers가 더하는 것 |
|---|---|---|
| rulesync, ruler | 많은 에이전트 지원(rulesync), 프로젝트와 전역 규칙, MCP 설정, 백업과 되돌리기(ruler) | OS 키체인 비밀값, PC 전용 값과 템플릿, 에이전트가 다시 쓰는 파일의 drift 감지, `project purge` |
| Microsoft APM | 매니페스트, 잠금 파일, Windows 설치를 갖춘 의존성 관리 | 프로젝트별 지시문 레이어, 고객사용 비공개 모드, `project purge` |
| chezmoi | 여러 PC의 dotfiles, 템플릿, 비밀번호 관리자 연동 | 에이전트별 형식과 위치에 대한 내장 지식. 원본 하나를 각 에이전트의 고유 파일로 변환함 |
| dotagents (iannuttall) | `.agents` 폴더 하나를 에이전트 6종에 심볼릭 링크로 연결, 전역과 프로젝트 범위, 백업 | 링크 대신 키 단위 병합, 에이전트 18종, MCP 서버와 에이전트 설정, 비밀값, PC 전용 값, `project purge` |
| agentrig | Claude Code, Codex, Cursor에서 쓰는 이식형 플러그인(스킬, MCP, 훅, 명령)과 공유 | 항상 적용되는 지시문 파일, 에이전트 설정, 키체인 비밀값, PC 전용 값 |
| Claude Code 플러그인, claude.ai 동기화 | 스킬, 명령, MCP의 공식 배포 | 항상 적용되는 지시문(플러그인의 `CLAUDE.md`는 읽지 않음)과 Claude 밖의 에이전트 |

이 비교는 2026-11-03 기준 각 프로젝트의 공식 문서를 바탕으로 합니다. 마지막 열은 agent-layers가 제공하고 그 문서에는 설명이 없는 내용입니다. 이 도구들은 빠르게 바뀌므로, 결정하기 전에 최신 문서를 확인하십시오.

agent-layers는 이 도구들과 함께 쓸 수 있습니다. 예를 들어 스킬은 Claude 플러그인 마켓플레이스로 배포하고, agent-layers 설치는 chezmoi에 맡길 수 있습니다.

## 피드백

오류, 개선 제안 등 모든 의견은 [의견 보내기](https://github.com/dongple-ex/agent-layers/issues/new?template=feedback.yml)로 남겨 주십시오.
필요하면 사용 버전(`agent-layers --version`)도 함께 적어 주십시오.

## 개발

```sh
npm test        # node --test, 의존성 없음
```

테스트는 모든 명령을 임시 홈 폴더(`--home`)에서 실행합니다. git 저장소를 쓰는 프로젝트 테스트와, 주석과 다른 표를 보존하는 TOML 편집기 테스트가 포함되어 있습니다.

## 상태

일반 릴리스 0.1.17입니다. npm 패키지 이름은 `agent-layers`입니다. 설치하지 않고 `npx agent-layers`로 실행하거나, 저장소를 내려받아 `node bin/agent-layers.js`로 실행할 수 있습니다.
