# 처음 쓰는 사람을 위한 agent-layers 가이드

작성일: 2026-10-05 · [English](GUIDE.en.md)

## 읽기 전에

이 문서는 agent-layers를 처음 쓰는 사람이 설치부터 매일 쓰는 방법까지 순서대로 따라 할 수 있게 정리한 안내서입니다. 처음이라면 PART 1을 읽고, PART 2의 시나리오 하나를 그대로 따라 하면 됩니다.

| 항목 | 내용 |
| --- | --- |
| 대상 | Claude Code, Codex, Gemini CLI 같은 AI 코딩 에이전트를 두 개 이상 쓰거나, 여러 PC에서 같은 설정을 쓰고 싶은 사람 |
| 기준 버전 | agent-layers 0.1.16 |
| 엔진 저장소 | [github.com/dongple-ex/agent-layers](https://github.com/dongple-ex/agent-layers) |
| 버전별 변경 내역 | [GitHub Releases](https://github.com/dongple-ex/agent-layers/releases) |
| 이번 버전의 검증 환경 | Windows 11 x64(Node.js 24.22.3, 18.17.0)와 Linux ARM64(Node.js 24.22.3, 18.17.0)에서 자동 테스트를 실행했고, Windows 11 x64에서는 설치한 패키지로 명령을 실행해 확인했습니다. macOS·iOS 실기기와 OS 키체인 연동은 이번 버전에서 검증하지 않았습니다 |

| PART | 다루는 내용 | 먼저 읽을 사람 |
| --- | --- | --- |
| 1 개념 | 무엇을 하는 도구인지, 꼭 알아야 할 용어, 저장소 사이의 관계 | 처음 접하는 사람 |
| 2 처음 설치 | 설정 저장소를 새로 만들기, 기존 설정을 새 PC로 가져오기 | 설치하려는 사람 |
| 3 일반적인 사용 | 규칙·스킬·MCP 추가, 프로젝트별 설정, 여러 PC 동기화, workflow로 작업 실행하기 (preview) | 설치를 마친 사람 |
| 4 점검과 문제 해결 | 점검 명령, 자주 묻는 질문, 되돌리기, 명령 요약 | 문제가 생긴 사람 |

---
---

# PART 1 — 개념

## agent-layers가 하는 일

agent-layers는 git 저장소 하나에 적어 둔 규칙·스킬·MCP 서버·설정을, PC에 설치된 여러 AI 에이전트가 각자 읽는 위치와 형식으로 바꿔 써 주는 명령줄 도구입니다. 특정 에이전트의 플러그인이 아니라 터미널에서 따로 실행하는 프로그램입니다.

| 없을 때의 문제 | agent-layers를 쓰면 |
| --- | --- |
| 에이전트마다 규칙 파일 이름과 위치가 다릅니다 (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md` 등) | 한 곳에 적으면 에이전트마다 맞는 위치와 형식으로 바꿔 씁니다 |
| PC를 바꾸면 설정을 처음부터 다시 만들어야 합니다 | git 저장소에서 명령 몇 개로 복원합니다 |
| 고객사 프로젝트가 끝나도 그 프로젝트용 설정과 대화 기록이 남습니다 | 프로젝트별 설정을 따로 두고, 끝나면 한 번에 지웁니다 |
| MCP 설정 파일에 비밀번호가 평문으로 남습니다 | 비밀번호는 OS 키체인에 두고, 설정에는 참조만 씁니다 |
| 설정을 바꾸면 무엇이 바뀌는지 알기 어렵습니다 | 쓰기 전에 미리 보기(`plan`)로 바뀌는 내용을 보여 주고, 덮어쓸 파일은 미리 백업합니다 |

대상 에이전트는 18종입니다: Claude Code, Codex, Gemini CLI, Antigravity, GitHub Copilot CLI, Cursor, OpenCode, Zed, Junie, Kiro, Amp, Factory, Devin, Qwen Code, Cline, Goose, Kimi Code, Grok Build. 에이전트별 설정 위치는 `agent-layers agents`로 확인합니다.

agent-layers가 하지 않는 일도 있습니다.

- 로그인 정보, 대화 기록, 캐시 같은 에이전트의 상태 파일은 동기화하지 않습니다.
- git commit과 push를 대신하지 않습니다. 저장소에 올리는 일은 사용자가 직접 합니다.
- 프로젝트 저장소에서 git이 추적하는 파일은 고치지 않습니다(private 모드).

## 꼭 알아야 할 용어

아래 6개만 알면 나머지 설명을 따라갈 수 있습니다. 가장 중요한 구분은 **엔진은 모두가 같은 것을 쓰고, 설정 저장소는 각자 만든다**는 점입니다.

| 용어 | 뜻 | 예 |
| --- | --- | --- |
| 엔진 | 설치해서 실행하는 `agent-layers` 프로그램 | `npm install --global agent-layers` |
| 설정 저장소 | 내 규칙·스킬·MCP·설정의 원본을 담는 git 저장소. 보통 비공개 GitHub 저장소로 둡니다 | `github.com/<계정>/my-agent-layers`, PC에서는 `~/.agent-layers/source` |
| base 레이어 | 설정 저장소의 `base/` 폴더. 모든 PC, 모든 프로젝트에 적용합니다 | 항상 지킬 작업 규칙, 자주 쓰는 스킬 |
| project 레이어 | 설정 저장소의 `projects/<이름>/` 폴더. 그 프로젝트 폴더에서만 적용하고, 끝나면 지웁니다 | 고객사 전용 MCP, 그 프로젝트에서만 쓸 개인 규칙 |
| 비밀값 참조 | 설정에 값 대신 적는 `${secret:이름}`. 실제 값은 PC마다 OS 키체인에 저장합니다 | `${secret:sample-a/api-token}` |
| plan / apply | `plan`은 바뀔 내용을 보여 주기만 하는 미리 보기이고, `apply`는 실제로 파일에 쓰는 명령입니다 | `agent-layers plan --diff` 뒤 `agent-layers apply` |

- OS 키체인은 Windows에서는 자격 증명 관리자, macOS에서는 키체인, Linux에서는 libsecret입니다.
- `~`는 홈 폴더입니다. Windows에서는 `C:\Users\<사용자>`입니다.

## 저장소와 명령의 관계

```mermaid
flowchart LR
  subgraph GH["GitHub"]
    SR["설정 저장소<br/>github.com/(계정)/my-agent-layers<br/>비공개 · 사람마다 하나"]
    ER["엔진 저장소<br/>github.com/dongple-ex/agent-layers<br/>공개 · 모두가 같은 엔진"]
  end
  subgraph PC["이 PC: 설정을 만드는 쪽"]
    SRC["로컬 설정 저장소<br/>~/.agent-layers/source<br/>여기서 고치고 커밋·push"]
    ENG["agent-layers 엔진<br/>npm 전역 설치"]
  end
  subgraph AG["이 PC: 에이전트가 읽는 곳"]
    HOME["홈 폴더 설정 (base 레이어)<br/>~/.claude, ~/.codex 등"]
    PROJ["프로젝트 폴더 (project 레이어)<br/>git이 무시하는 파일만"]
  end
  SR -- "init --from · sync" --> SRC
  SRC -- "git push (직접)" --> SR
  ER -- "npm install --global" --> ENG
  SRC -- "읽음" --> ENG
  ENG -- "apply" --> HOME
  ENG -- "project apply" --> PROJ
  HOME -. "import (선택)" .-> SRC
  style SRC fill:#1f4a30,stroke:#5ddb8f,color:#eafaf0
  style SR fill:#1f3a5a,stroke:#63a8f0,color:#e3f0fd
  style ER fill:#1f3a5a,stroke:#63a8f0,color:#e3f0fd
  style ENG fill:#1f3a5a,stroke:#63a8f0,color:#e3f0fd
  style HOME fill:#1f3a5a,stroke:#63a8f0,color:#e3f0fd
  style PROJ fill:#1f3a5a,stroke:#63a8f0,color:#e3f0fd
```

고치는 곳은 로컬 설정 저장소 하나이고, 에이전트 설정은 `apply`로 만들어집니다. 로컬 설정 저장소를 고친 뒤 `apply`를 실행하면 엔진이 에이전트마다 맞는 형식으로 씁니다. GitHub로 올리는 `git push`와, 이 PC의 기존 설정을 설정 저장소로 가져오는 `import`는 필요할 때 사용자가 직접 실행합니다.

고객사나 팀이 함께 쓰는 프로젝트 저장소는 이 그림과 별개입니다. agent-layers는 그 저장소에서 커밋되는 파일을 바꾸지 않고, git이 무시하는 파일에만 씁니다(private 모드).

---
---

# PART 2 — 처음 설치

## 준비물

꼭 필요한 것은 Node.js와 git 두 가지입니다. 설정 저장소를 다른 PC와 나눠 쓰려면 GitHub 계정도 필요합니다.

| 준비물 | 필요한 이유 | 확인 방법 |
| --- | --- | --- |
| Node.js 18.17 이상 | 엔진을 실행합니다. 다른 패키지는 필요하지 않습니다 | `node --version` |
| git | 설정 저장소를 GitHub에서 내려받고 동기화합니다 | `git --version` |
| GitHub 계정 | 설정 저장소를 비공개로 보관합니다. 한 PC에서만 쓸 때는 없어도 됩니다 | github.com 로그인 |
| AI 에이전트 1개 이상 | 설정을 적용할 대상입니다 | 설치 후 `agent-layers doctor` |
| GitHub CLI(`gh`), 선택 | 비공개 저장소를 명령으로 만들 때 편합니다. 웹에서 만들어도 됩니다 | `gh --version` |

- Windows에서는 git이나 Node.js가 없으면 설치 스크립트(`install.ps1`)가 winget으로 설치합니다.
- macOS·Linux에서는 설치 스크립트(`install.sh`)가 Homebrew나 이미 설치된 Node.js를 씁니다.
- 프로그램을 새로 설치한 뒤에는 터미널을 새로 열어야 새 명령이 인식됩니다. VS Code 안의 터미널은 VS Code를 다시 시작해야 합니다.

## 시나리오 A: 처음부터 만들기

설정 저장소가 아직 없다면 이 순서를 따릅니다. 예시가 들어 있는 템플릿으로 저장소를 만들고, 예시를 내 규칙으로 바꾼 뒤 적용하고 GitHub에 올립니다.

1. 엔진을 설치합니다.

   ```text
   npm install --global agent-layers
   agent-layers --help
   ```

2. 설정 저장소를 만듭니다. `~/.agent-layers/source`에 템플릿이 복사되고, 이 폴더가 원본으로 등록됩니다.

   ```text
   agent-layers init
   ```

   기본 규칙 템플릿은 영어로 되어 있습니다. 개인 설정 파일인 `base/instructions/05-persona.md`(호칭, 응답 언어, 말투, 보고 형식)는 이 PC에 있는 기존 에이전트 지시문의 언어로 만들어집니다. 기존 지시문이 한국어 위주면 한국어로, 영어 위주이거나 지시문이 없으면 영어로 만들어집니다. 언어를 직접 정하려면 `agent-layers init --lang ko`처럼 `--lang ko` 또는 `--lang en`을 붙입니다.

3. 이 PC에서 찾은 에이전트와 위험한 설정을 점검합니다. 이 단계에서는 아무 파일도 바꾸지 않습니다.

   ```text
   agent-layers doctor
   ```

4. 템플릿의 예시를 내 내용으로 바꿉니다. 무엇을 어디에 넣는지는 PART 3의 표를 참고합니다.
   - `base/instructions/`의 예시 규칙 3개와 페르소나 파일(`05-persona.md`)을 내 규칙으로 고칩니다.
   - 필요 없는 예시(`projects/example/`, `base/skills/commit-message/` 등)는 지웁니다.
   - `base/mcp/github.jsonc`는 `"enabled": false`라서 그대로 두면 적용되지 않습니다.
   - 이미 쓰던 설정을 가져오려면 `agent-layers import`를 씁니다(PART 4 자주 묻는 질문 참고).

5. 바뀔 내용을 미리 봅니다. 파일마다 만들기(`create`), 고치기(`update`), 충돌(`conflict`)이 표시됩니다.

   ```text
   agent-layers plan --diff
   ```

6. 적용합니다. 확인 질문에 `y`를 입력하면 씁니다.

   ```text
   agent-layers apply
   ```

7. 에이전트를 새로 시작해서 규칙이 적용되었는지 확인합니다. 에이전트는 세션을 시작할 때 규칙을 읽습니다.

8. GitHub에 비공개 저장소로 올립니다. 아래는 GitHub CLI에 로그인한 경우입니다.

   ```text
   cd ~/.agent-layers/source
   git init
   git add .
   git commit -m "agent setup"
   gh repo create my-agent-layers --private --source . --remote origin --push
   ```

- GitHub CLI가 없으면 웹에서 README 없이 빈 비공개 저장소를 만든 뒤, `git remote add origin <저장소 주소>`와 `git push -u origin HEAD`를 실행합니다.
- 템플릿에는 push할 때마다 저장소를 검사하는 GitHub Actions(`.github/workflows/validate.yml`)가 들어 있습니다.

⚠️ 설정 저장소는 공개로 만들지 않습니다. 업무 규칙이나 고객사 이름이 들어갈 수 있습니다.

## 시나리오 B: 새 PC에 가져오기

이미 GitHub에 설정 저장소가 있다면 새 PC에서는 설치 스크립트 하나로 끝납니다. 스크립트는 설치, 저장소 복제, 점검, 미리 보기까지 하고, 실제 적용은 결과를 본 뒤 직접 합니다.

Windows(PowerShell):

```text
Invoke-RestMethod https://raw.githubusercontent.com/dongple-ex/agent-layers/main/install/install.ps1 -OutFile install-agent-layers.ps1
powershell -ExecutionPolicy Bypass -File .\install-agent-layers.ps1 -Repo https://github.com/<계정>/my-agent-layers.git
```

macOS·Linux:

```text
curl -fsSL https://raw.githubusercontent.com/dongple-ex/agent-layers/main/install/install.sh -o install-agent-layers.sh
sh install-agent-layers.sh https://github.com/<계정>/my-agent-layers.git
```

두 스크립트가 하는 일은 같습니다.

1. git과 Node.js가 없으면 설치합니다.
2. 엔진을 설치합니다.
3. 설정 저장소를 `~/.agent-layers/source`로 복제하고 원본으로 등록합니다.
4. `doctor`, `secrets check`, `plan`을 차례로 실행해 결과만 보여 줍니다.

그다음 이 PC에 없는 비밀값을 저장하고 적용합니다.

```text
agent-layers secrets set <비밀값 이름>
agent-layers apply
```

스크립트 없이 직접 할 때는 아래 순서를 따릅니다.

```text
npm install --global agent-layers
agent-layers init --from https://github.com/<계정>/my-agent-layers.git
agent-layers doctor
agent-layers secrets check
agent-layers plan --diff
agent-layers apply
```

- 비공개 저장소를 처음 복제할 때 GitHub 로그인 창이 한 번 뜹니다.
- 스크립트를 바로 실행하지 않고 파일로 내려받는 이유는, 실행하기 전에 내용을 열어 확인할 수 있게 하기 위해서입니다.
- 스크립트가 마지막에 적용까지 실행하게 하려면 Windows에서는 `-Apply`를 붙이고, macOS·Linux에서는 `AGENT_LAYERS_APPLY=1`을 설정합니다. 이 경우에도 쓰기 전에 확인 질문은 나옵니다.
- 새 PC에 이미 있던 설정은 지우지 않습니다. 규칙 파일에는 관리 블록만 추가하고, 설정 파일은 저장소에 적은 키만 병합합니다.

⚠️ `~/.agent-layers/source`에 이미 파일이 있으면 `init --from`은 멈춥니다. 다른 폴더를 쓰려면 `agent-layers init <폴더> --from <주소>`처럼 폴더를 지정합니다.

---
---

# PART 3 — 일반적인 사용

## 규칙과 스킬 고치기

설정을 바꿀 때는 에이전트의 설정 파일을 직접 고치지 않고, 설정 저장소(`~/.agent-layers/source`)를 고친 뒤 적용합니다. 순서는 항상 같습니다.

1. 설정 저장소의 파일을 고칩니다.
2. `agent-layers plan --diff`로 바뀔 내용을 확인합니다.
3. `agent-layers apply`로 적용합니다.
4. `git commit`, `git push`로 저장소에 올립니다.

무엇을 어디에 넣는지는 아래 표를 참고합니다. 경로는 모두 설정 저장소를 기준으로 적었습니다.

| 넣고 싶은 것 | 넣는 곳 | 에이전트가 읽는 방식 |
| --- | --- | --- |
| 항상 지킬 규칙 | `base/instructions/<번호>-<이름>.md` | 세션을 시작할 때마다 읽습니다. 규칙 파일 하나만 읽는 에이전트에는 파일 이름 순서대로 합쳐서 씁니다 |
| 특정 경로에만 적용할 규칙 | 위와 같은 파일 앞부분에 `paths:` 지정 | 지원하는 에이전트(Claude, Copilot, Antigravity 등)만 경로별로 적용합니다 |
| PC마다 다른 값이 들어간 규칙 | `base/instructions/<이름>.md.tmpl` | `{{home}}`, `{{os}}`, `{{vars.이름}}`이 PC별 값으로 바뀝니다 |
| 필요할 때만 읽을 지식·절차 | `base/skills/<이름>/SKILL.md` | 설명(`description`)에 적은 상황이 되면 에이전트가 읽습니다 |
| 슬래시 명령 | `base/commands/<이름>.md` | Claude는 Markdown, Gemini는 TOML로 변환됩니다 |
| 서브에이전트 | `base/agents/<이름>.md` | Claude에만 적용됩니다 |
| 에이전트 설정값 | `base/settings/claude.json`, `codex.toml`, `gemini.json` | 적은 키만 병합하고, 나머지 기존 설정은 그대로 둡니다 |
| 운영체제별 설정값 | `base/settings/claude@windows.json`처럼 `@운영체제`를 붙인 파일 | 그 운영체제에서만 병합됩니다 |
| 관리를 그만둘 설정 키 | `base/settings/_forget.jsonc`, 예: `{ "codex": ["model"] }` | 설정 파일에서 뺀 키를 지우지 않고 관리 대상에서만 뺍니다. 값은 그대로 남습니다 |
| 그대로 복사할 파일 | `base/files/<에이전트>/...` | 에이전트 홈 폴더로 복사됩니다. `.tmpl`은 변수를 채운 뒤 복사합니다 |

스킬은 아래 형식으로 씁니다. 에이전트는 `description`을 보고 스킬을 읽을지 정하므로, 무엇을 담았는지와 언제 쓰는지를 함께 적습니다. 이름은 64자 이내로 영문 소문자, 숫자, `-`만 씁니다.

```markdown
---
name: commit-message
description: "커밋 메시지 작성 규칙(제목 길이, 본문 형식). 커밋 메시지를 쓸 때 사용한다."
---

# 커밋 메시지 규칙

본문
```

- 특정 에이전트에만 배포하려면 스킬 폴더에 `agent-layers.jsonc`를 만들고 `{ "targets": ["claude"] }`처럼 적습니다.
- `targets`에 agent-layers가 모르는 에이전트 이름이 있으면 `validate`, `plan`, `apply`가 `unknown target` 오류로 멈춥니다. `plan`과 `apply`는 파일을 쓰기 전에 멈춥니다.
- `{ "targets": [] }`처럼 빈 목록을 적으면 그 스킬은 어느 에이전트에도 배포되지 않습니다.
- 항상 지킬 규칙은 에이전트가 세션마다 읽으므로 짧게 유지합니다. 길고 가끔만 필요한 절차는 스킬로 둡니다. Codex 공식 문서에 따르면, 프로젝트의 `AGENTS.md` 파일은 합쳐서 기본 32 KiB(`project_doc_max_bytes`)까지만 읽습니다.

⚠️ `~/.claude/rules/agent-layers/`처럼 agent-layers가 쓴 파일을 직접 고치면, 다음 적용 때 "바깥에서 바뀐 파일(drift)"로 보고 건너뜁니다. 항상 설정 저장소를 고칩니다.

## MCP 서버와 비밀값

MCP 서버는 `mcp/<이름>.jsonc`에 에이전트와 상관없는 공통 형식으로 한 번만 적으면, 에이전트마다 맞는 형식으로 변환됩니다. 비밀번호나 토큰은 값 대신 `${secret:이름}`으로 적고, 실제 값은 PC마다 키체인에 한 번 저장합니다.

- 모든 프로젝트에서 쓸 서버: `base/mcp/<이름>.jsonc`
- 한 프로젝트에서만 쓸 서버: `projects/<프로젝트>/mcp/<이름>.jsonc`

PC에서 실행하는 서버(stdio)의 예입니다.

```jsonc
{
  "command": "npx",
  "args": ["-y", "example-mcp-server"],
  "env": {
    "EXAMPLE_API_TOKEN": "${secret:example/api-token}"
  }
}
```

원격 서버(HTTP)의 예입니다. 설정 저장소 템플릿의 `base/mcp/github.jsonc`에서 enabled 줄을 뺀 형태입니다.

```jsonc
{
  "transport": "http",
  "url": "https://api.githubcopilot.com/mcp/",
  "headers": { "Authorization": "Bearer ${secret:github/token}" },
  "targets": ["claude", "codex", "gemini", "copilot", "cursor"]
}
```

| 키 | 뜻 |
| --- | --- |
| `command`, `args`, `env` | PC에서 실행할 명령, 인자, 환경 변수 |
| `transport`, `url`, `headers` | 원격 서버의 연결 방식과 주소, 요청 헤더 |
| `enabled` | `false`면 적용하지 않습니다 |
| `targets` | 이 서버를 적용할 에이전트. 없으면 설정 저장소의 전체 대상에 적용합니다 |
| `${secret:이름}` | 키체인에 저장한 비밀값 |
| `${env:이름}` | 이 PC의 환경 변수 |

비밀값은 아래 명령으로 다룹니다. 이름에는 영문, 숫자, `_ . / -`를 쓸 수 있고, `프로젝트/용도`처럼 지으면 알아보기 쉽습니다.

```text
agent-layers secrets set example/api-token
agent-layers secrets check
agent-layers secrets list
agent-layers secrets delete example/api-token
```

- `secrets set`은 값을 물어보고, 입력한 값은 화면에 보이지 않습니다.
- `secrets check`는 설정 저장소가 참조하는데 이 PC에 아직 없는 비밀값을 보여 줍니다.
- PC에서 실행하는 서버는 `agent-layers exec`로 감싸서 등록됩니다. 서버가 시작될 때 exec가 키체인에서 값을 읽어 환경 변수로 넘깁니다.
- 원격 서버는 환경 변수 참조로 등록됩니다. 환경 변수 참조를 지원하지 않는 에이전트에는 그 서버를 쓰지 않고 경고를 출력합니다.
- 원격 서버에는 agent-layers가 키체인 값을 전달하지 않습니다. `plan`이 `GITHUB_TOKEN <- secret:github/token`처럼 보여 주는 환경 변수가 에이전트를 시작하는 환경에 있어야 합니다. 직접 설정하거나, exec로 에이전트를 시작합니다: `agent-layers exec --env GITHUB_TOKEN=@@secret:github/token@@ -- claude`. Windows PowerShell 5.1에서는 따옴표 없는 `--`가 지워져 사용법 오류가 나므로, `'--'`로 감싸거나 `agent-layers.cmd`를 실행합니다.

키체인이 필요 없는 경우도 있습니다.

| 경우 | 필요한 것 |
| --- | --- |
| 비밀값이 없는 서버 | 없음. 정의 파일만 만듭니다 |
| 브라우저 로그인(OAuth)으로 인증하는 원격 서버 | 없음. 처음 연결할 때 에이전트가 로그인 창을 띄우고 토큰을 직접 보관합니다 |
| 환경 변수로 관리하고 싶을 때 | `AGENT_LAYERS_SECRET_<이름>` 환경 변수. 이름은 대문자로 바꾸고 영문·숫자 외의 문자는 `_`로 바꿉니다. 예: `example/api-token` → `AGENT_LAYERS_SECRET_EXAMPLE_API_TOKEN` |
| 1Password를 쓸 때 | 비밀값 이름을 `op://` 경로로 연결합니다 |

⚠️ 키체인 방식으로 등록한 서버는 agent-layers를 지우거나 키체인 항목을 지우면 시작되지 않습니다.

## 프로젝트별 설정(project 레이어)

project 레이어는 특정 프로젝트 폴더에서만 쓰는 내 설정입니다. 고객사 저장소처럼 팀이 함께 쓰는 저장소를 바꾸지 않고 내 규칙이나 MCP를 추가할 때 쓰고, 프로젝트가 끝나면 한 번에 지웁니다.

1. 프로젝트 레이어를 만듭니다. 설정 저장소에 `projects/sample-a/project.jsonc`가 생깁니다.

   ```text
   agent-layers project init sample-a --mode private --remote "github.com/sample-a/*"
   ```

2. 내용을 넣습니다. 폴더 구성은 base와 같습니다: `projects/sample-a/instructions/`, `skills/`, `mcp/`.

3. 프로젝트 폴더로 이동해서 미리 보고 적용합니다. 이름을 생략하면 현재 폴더로 프로젝트를 찾습니다.

   ```text
   agent-layers project plan --diff
   agent-layers project apply
   ```

4. 프로젝트가 끝나면 지우고, 설정 저장소에서도 `projects/sample-a/`를 지운 뒤 커밋합니다.

   ```text
   agent-layers project purge sample-a
   ```

프로젝트는 폴더 경로가 아니라 아래 기준으로 찾습니다. 그래서 PC마다 폴더 위치가 달라도 같은 프로젝트로 인식합니다.

| 옵션 | 기준 | 예 |
| --- | --- | --- |
| `--remote` | git 원격 주소. `*`를 쓸 수 있습니다 | `"github.com/sample-a/*"` |
| `--dir-name` | 폴더 이름. 원격 주소가 없는 저장소에 씁니다 | `sample-a_workspace` |

모드는 두 가지입니다.

| 모드 | 프로젝트 폴더에 쓰는 파일 | 쓰는 경우 |
| --- | --- | --- |
| private | git이 무시하는 파일만 씁니다(`.claude/rules/agent-layers/project-<이름>.md` 등). 그 경로는 `.git/info/exclude`에 등록합니다 | 고객사·팀 저장소. git이 추적하는 파일은 고치지 않습니다 |
| shared | 커밋할 수 있는 파일을 씁니다(`AGENTS.md` 블록, 환경 변수 참조만 들어간 `.mcp.json`) | 내가 관리하고 팀과 함께 쓰는 저장소 |

`project.jsonc`에서 자주 바꾸는 항목입니다.

| 항목 | 뜻 |
| --- | --- |
| `"name": "sample-a"` | 프로젝트 이름입니다. 생략하면 폴더 이름을 씁니다. 영문자나 숫자로 시작하고 영문자, 숫자, `.`, `_`, `-`만 씁니다. 이 규칙에 맞지 않으면 오류가 납니다 |
| `"targets": "inherit"` | 설정 저장소 전체 대상을 따릅니다. `["claude"]`처럼 적으면 그 에이전트에만 적용합니다 |
| `"memory": { "claude": "project" }` | Claude 자동 메모리를 프로젝트 폴더 안(git 제외)에 두어, 폴더와 함께 지울 수 있게 합니다. `"project"` 대신 프로젝트 폴더 안의 상대 경로를 적을 수도 있습니다. 프로젝트 폴더 밖 경로는 적용하지 않고 오류로 알립니다 |
| `"purge": { "agentData": true }` | `purge`할 때 그 프로젝트의 에이전트 대화 기록도 함께 지웁니다 |

⚠️ `project purge`는 되돌리기용 명령이 아닙니다. `agentData`가 `true`이면 그 프로젝트 폴더의 Claude 대화 기록과 메모리, Gemini 기록, Codex 세션 기록까지 지웁니다. 기록을 남기려면 `--keep-agent-data`를 붙입니다.

- 지우는 범위는 프로젝트 단위가 아니라 프로젝트 폴더 단위입니다. 같은 폴더에 다른 프로젝트가 적용되어 있으면 기록을 지우지 않고 검토 목록으로만 보여 줍니다. 그래도 지우려면 `--agent-data`를 붙입니다.
- 프로젝트 정의를 먼저 지운 뒤 purge하면, 적용할 때 기록해 둔 `agentData` 값을 씁니다. 기록이 없으면(0.1.12 이하로 적용한 경우) 기록을 남기고, 지우려면 `--agent-data`를 붙이라고 알립니다.
- 기록을 남길 때는 `Agent data: kept (이유)` 줄을 출력하고, 프로젝트 폴더 안의 메모리 폴더(`memory.claude`)는 `.git/info/exclude`에 남겨 git에 드러나지 않게 합니다.
- `memory.claude`에 직접 적은 폴더는 기록을 지울 때 함께 지웁니다. 그 폴더에 git이 추적하는 파일이 있으면 지우지 않고 검토 목록으로 보여 줍니다.

### 다른 설정 저장소의 프로젝트 가져오기

프로젝트 하나만 다른 사람과 함께 쓰려면, 그 프로젝트만 들어 있는 설정 저장소를 따로 만들고 `extends`의 `projects` 필드로 가져옵니다. 가져온 프로젝트는 내 `projects/`에 있는 프로젝트와 똑같이 `project detect`, `project apply`, `project purge`로 다룹니다.

```jsonc
"extends": [
  { "name": "sample-a", "projects": "../sample-a-agent-layers/projects", "git": "https://github.com/<계정>/sample-a-agent-layers.git", "optional": true }
]
```

| 필드 | 뜻 |
| --- | --- |
| `projects` | 가져올 저장소의 `projects` 폴더. 설정 저장소 기준 상대 경로로 씁니다 |
| `path` | 가져올 저장소의 base 레이어. 프로젝트만 가져올 때는 생략합니다 |
| `git` | 폴더가 없거나 비어 있을 때 `agent-layers sync`가 복제할 주소. `path`가 없으면 `projects`의 상위 폴더에 복제합니다. `path`가 있으면 저장소 안의 같은 폴더를 `path`(또는 `projects`)가 가리키도록 저장소 최상위 위치를 정하며, 없거나 비어 있는 폴더에만 복제합니다. `../team/base`이면 저장소에 `base` 폴더가 있을 때 `../team`에, 없으면 `../team/base`에 복제합니다. 그 위치가 파일이 있는 폴더이면 `path` 안에 복제하지 않고 오류로 멈춥니다 |
| `optional` | `true`이면 폴더가 없어도 `validate`가 오류로 보지 않습니다 |

- `agent-layers sync`는 가져온 저장소도 `git pull --ff-only`합니다.
- `agent-layers project list`의 `from` 열에 `source`(내 저장소) 또는 `extends:<이름>`이 표시됩니다.
- 내 저장소와 가져온 저장소에 같은 이름의 프로젝트가 있으면 오류가 납니다. 적용 기록을 프로젝트 이름으로 구분하기 때문입니다. 한쪽 이름을 바꿉니다.
- `project purge --remove-source`는 내 저장소의 프로젝트만 지웁니다. 가져온 프로젝트의 소스는 그 저장소에서 지웁니다.
- `path`로 가져온 base 레이어와 내 base 레이어에 같은 이름의 규칙·스킬·명령·서브에이전트·MCP 서버가 있으면 내 것이 배포됩니다. 이때 `plan`, `apply`, `sync`가 `warn ... overrides layer <이름>; the version from extends layer <이름> is not deployed`로 알립니다. 가져온 쪽을 쓰려면 내 저장소에서 같은 이름의 항목을 지웁니다.

### 프로젝트를 골라서 내려받기

`agent-layers sync --select`는 로컬 설정 저장소에 등록된 프로젝트와 외부 프로젝트 저장소를 보여 줍니다. 번호나 이름을 쉼표로 구분해 입력합니다. 아무것도 입력하지 않거나, Ctrl+C를 누르거나, 입력이 끝나면(EOF) 내려받지 않고 취소합니다.

| 목적 | 명령 |
| --- | --- |
| 목록에서 여러 항목 선택 | `agent-layers sync --select` |
| 이미 받은 프로젝트를 이름으로 선택 | `agent-layers sync --projects sample-a,sample-b` |
| 아직 받지 않은 외부 프로젝트 저장소 선택 | `agent-layers sync --projects extends:team` |
| 받은 프로젝트 확인 | `agent-layers project list` |
| 적용할 내용 미리 보기 | `agent-layers project plan sample-a --path ./sample-a --diff` |
| 프로젝트 설정 적용 | `agent-layers project apply sample-a --path ./sample-a` |

- `extends:team`의 `team`은 `agent-layers.jsonc`에 등록한 `extends` 항목의 `name`입니다. 아직 받지 않은 저장소에 들어 있는 프로젝트의 이름은 내려받은 뒤에 확인할 수 있습니다.
- 프로젝트를 골라도 Git 저장소는 통째로 복제하거나 `pull --ff-only`합니다. 같은 저장소에서 프로젝트를 여러 개 골라도 저장소는 한 번만 갱신하고, 그 저장소에 있는 다른 프로젝트 파일도 함께 갱신됩니다.
- 내 설정 저장소의 프로젝트를 선택하면 내 설정 저장소 전체를 갱신합니다. 외부 저장소만 선택하면 내 설정 저장소와 선택하지 않은 다른 저장소는 갱신하지 않습니다.
- 골라서 내려받을 때는 base와 프로젝트 설정을 적용하지 않습니다. 단수형 `sync --project <이름>`은 적용 범위를 정하는 옵션이며, 내려받을 대상을 고르는 복수형 `--projects`와 다릅니다.
- `--select`는 터미널에서만 사용할 수 있습니다. 스크립트로 실행할 때는 `--projects`를 쓰고, `--yes`를 붙여도 선택을 대신하지 않습니다.
- 잘못되거나 모호한 이름을 주거나, `--select`와 `--projects`를 함께 쓰거나, 적용 옵션과 함께 쓰면 Git 작업을 시작하기 전에 오류로 멈춥니다.
- Git 갱신이 실패하면 남은 저장소는 갱신하지 않고 멈춥니다. 이미 갱신한 저장소는 자동으로 되돌리지 않습니다. 문제를 해결한 뒤 같은 명령을 다시 실행합니다.

## 여러 PC 동기화와 적용 대상 조절

한 PC에서 고친 설정을 push하고, 다른 PC에서 `agent-layers sync`를 실행하면 같은 상태가 됩니다. `sync`는 설정 저장소를 `git pull --ff-only`한 뒤 base 레이어를 적용합니다.

| 하는 일 | 명령 |
| --- | --- |
| 다른 PC의 변경을 받아 적용 | `agent-layers sync` |
| 프로젝트 설정까지 반영 | 프로젝트 폴더에서 `agent-layers project apply` |
| 이번 한 번만 일부 에이전트에 적용 | `agent-layers apply --only claude,codex` |
| 이번 한 번만 일부 에이전트 제외 | `agent-layers apply --skip zed` |
| 제외한 에이전트에 이미 쓴 내용까지 정리 | `agent-layers apply --only claude --prune` |

적용 대상을 고정해 두는 방법은 세 가지입니다.

| 범위 | 설정 위치 | 예 |
| --- | --- | --- |
| 모든 PC | 설정 저장소 `agent-layers.jsonc`의 `targets` | `"auto"`(각 PC에서 찾은 에이전트), `"all"`, 또는 `["claude", "codex"]` |
| 한 프로젝트 | `projects/<이름>/project.jsonc`의 `targets` | `["claude"]` |
| 이 PC만 | `~/.agent-layers/config.jsonc`의 `targets` | `{ "include": ["cursor"], "exclude": ["zed"] }` |

- 새 에이전트를 설치했을 때 `targets`가 `"auto"`이면 다음 적용부터 자동으로 포함됩니다. 목록으로 적었다면 이름을 추가합니다.
- PC마다 다른 값(스크린샷 폴더 등)은 `~/.agent-layers/config.jsonc`의 `vars`에 둡니다. 이 파일은 설정 저장소에 들어가지 않습니다.
- Codex 데스크톱 앱처럼 앱이 설정 파일을 다시 쓰는 경우가 있습니다. 가끔 `agent-layers status`로 확인하고, 바뀐 것이 있으면 다시 적용합니다.

## workflow로 작업 실행하기 (preview)

agent-layers의 중심 목적은 여러 AI 도구에서 팀의 규칙과 설정을 일관되게 사용하는 것입니다. 공통 설정과 역할 정의는 workflow 없이 관리하고 배포할 수 있으며, 역할 정의는 이 설정 관리의 확장입니다. 사용하는 AI의 기본 작업 분배 기능으로 충분하면 그 기능을 사용합니다. 반복 작업에 고정된 검사·결과 기록·재개 절차가 필요할 때 workflow를 선택합니다. 작업이 길다는 이유만으로 선택할 필요는 없습니다.

`agent-layers workflow`는 정책 파일에 적은 AI CLI를 실행해서, 목표를 단계별 계획으로 나누고 별도 git worktree에서 구현합니다. 필수 검사와 Reviewer, Auditor 역할의 검토를 모두 통과해야 실행을 완료로 판정합니다. 설정을 배포하는 `plan`, `apply`, `sync`와는 별개의 기능입니다. preview 기능이므로 다음 버전에서 명령과 출력이 바뀔 수 있습니다.

### 작업별 AI 배정 (schema v2)

[`policy.multi-agent.example.jsonc`](../templates/workflow/policy.multi-agent.example.jsonc)를 수정해 사용합니다. 0.1.9에 추가된 선택 기능이며 실제 네 CLI를 함께 실행한 검증은 아직 없습니다. 모델 ID·인증·권한은 환경별로 정하고 `SET_*_MODEL` 표시를 채운 뒤 실행합니다.

| 설정 | 계약 |
| --- | --- |
| `agents.<id>` | `description`, `allowedRoles`, `command`, `args`, `model`, `env`, `input`, `output` |
| 인자 | 전체 인자 `{{model}}`이 정확히 1개. `input: argument`일 때만 `{{prompt}}`도 정확히 1개. 셸 평가 없음 |
| 입력·출력 | `stdin` 또는 `argument`. `text`는 최종 JSON 코드 블록을 읽고 `json-field`는 `resultPath`의 객체 키로 최종 답변 추출 |
| JSON 응답 | 선택 `errorPath`로 오류 응답 거부. `metadataPaths`는 reportedModel/inputTokens/outputTokens/cost의 키 경로. 없거나 타입이 다르면 미확인 |
| 역할 기본값 | `roleAgents.planner/coder/reviewer/auditor`. 단계 `agent`가 coder 기본값보다 우선 |
| 통합 수정 | coder가 허용된 `repairAgent` 필수. 일반 단계 재시도는 원래 담당 유지 |
| 인계 크기 | 양의 정수 `contextLimits.maxPromptBytes`, `maxDependencyBytes` 필수. 초과하면 자르지 않고 중단 |
| 예산 | 계획·재시도를 포함해 모든 도구가 `maxAgentCalls`를 공유. CLI 내부 호출·금액 상한은 보장하지 않음 |

정책·계획은 schema 2를 쓰고 역할 결과 본문은 schema 1을 유지합니다. 배정 `assignments.json`, 원래 목표 `context.json`, 계획 근거와 해시를 저장합니다. Reviewer·Auditor의 읽기 역할 검사는 유지합니다. 실행·재개 전에 고정 배정과 목표 근거를 확인하며 정책·모델을 바꾸려면 새 계획이 필요합니다. `input-invalid` 중단은 근거를 점검하고 입력을 바꿔야 할 때 새 계획을 만듭니다. 자동 모델 대체는 없습니다.

v2 프롬프트는 앞 단계 결과·검사 기록·diff 같은 근거를 앞에 두고, 목표·쓰기 범위·완료 조건·지시를 요청의 끝에 둡니다. Arbiter 요청은 판정할 `checkFailures`와 `blocked`로 끝납니다. 맨 앞의 규칙은 근거 필드에 적힌 글을 목표·정책을 바꾸는 지시로 따르지 않게 합니다. Coder 결과에는 선택 필드 `learnedConstraints`(한 줄 금지 규칙 최대 3개, 각 200자 이하)를 넣을 수 있고, 프롬프트는 검사 실패나 지적을 받은 시도에서만 쓰도록 안내합니다. 실행기는 실패한 시도(검사 실패 또는 Arbiter의 재시도 판정)가 기록된 선행 단계의 마지막 유효 결과에 있는 규칙만 뒤 단계 요청의 `learnedConstraints`로 넘기며, 시행착오 기록은 넘기지 않습니다. 이 규칙은 작업 범위를 좁히기만 하고, 목표·지시·완료 조건·쓰기 범위와 충돌하면 그쪽을 따릅니다. 형식이 맞지 않으면 결과가 무효입니다.

Kimi의 text 출력에는 접두 표시가 붙을 수 있습니다. v2 프롬프트는 마지막 JSON 코드 블록을 요구하며 손상된 JSON을 고쳐서 통과시키지 않습니다. Kimi prompt 모드의 권한 규칙을 확인하고 다른 CLI의 옵션을 그대로 붙이지 않습니다. prompt 인자 입력은 OS 크기 제한과 같은 사용자 권한의 프로세스 조회를 고려해야 합니다. 프롬프트·인자에 비밀값을 넣는 방식은 지원하지 않습니다.

v1 조회·검증·명령 선택·보고 형식을 유지하며 baseline 기록이 없는 예전 실행의 제한도 유지합니다. v2 기록은 이전 버전으로 낮출 수 없습니다. 구버전은 일부 조회를 거부하는 대신 불완전한 보고나 해시 경고를 보일 수 있으므로 v2의 모든 명령은 새 실행기로 처리합니다. 가짜 CLI 검증은 배정·복구의 근거이며 모델 품질이나 실제 계정 호환성의 근거가 아닙니다.

### 시작 순서

1. 대상 저장소의 변경을 커밋합니다. 커밋하지 않은 변경이 있으면 `plan`과 `run`이 종료 코드 2로 거부합니다.
2. 목표 파일과 정책 파일을 저장소 밖에 만듭니다. 저장소 안에 새 파일을 두면 커밋하지 않은 변경으로 봅니다. 정책은 [`templates/workflow/policy.example.jsonc`](../templates/workflow/policy.example.jsonc)를 복사해서 고칩니다.
3. 대상 저장소 폴더에서 아래 명령을 차례로 실행합니다. `<run-id>`에는 `plan`이 출력한 실행 ID를 씁니다. 다른 폴더에서 실행하려면 `plan`, `run`, `resume`에 `--path <저장소>`를 붙입니다.

```sh
agent-layers workflow plan --goal-file ../goal.md --config ../policy.jsonc
agent-layers workflow validate <run-id>
agent-layers workflow run <run-id>
agent-layers workflow report <run-id>
```

| 명령 | 하는 일 | AI 호출 |
| --- | --- | --- |
| `workflow plan` | 임시 worktree에서 준비 명령과 검사를 한 번 실행한 뒤, Planner 역할로 계획을 만들고 실행 ID를 출력합니다 | 있음 |
| `workflow validate <run-id>` | 저장된 계획, 정책, 기록을 검사합니다 | 없음 |
| `workflow run <run-id>` | 별도 worktree에서 계획을 실행합니다 | 있음 |
| `workflow status <run-id>` | 단계 상태, 시도 횟수, 사용량을 보여 줍니다 | 없음 |
| `workflow report <run-id>` | 검사 결과, 산출물, 남은 단계, 보장하지 않는 범위를 보여 줍니다 | 없음 |
| `workflow resume <run-id>` | 멈춘 실행을 이어 갑니다. 이어 갈 수 없는 이유로 멈췄으면 AI를 호출하지 않고 끝납니다. 상한에 닿아 멈춘 실행은 `--add-agent-calls <n>`이나 `--add-seconds <n>`으로 더할 값을 승인해야 이어 갑니다 | 이어 갈 때만 |
| `workflow cancel <run-id>` | 진행 중인 실행에 중단을 요청하고 결과를 기다립니다. 실행 중인 터미널의 Ctrl+C도 같은 일을 합니다 | 없음 |

실행이 멈춘 이유는 실행 상태와 단계의 `last error` 열에 나옵니다. `BLOCKED`로 멈췄을 때는 대부분 `workflow report`의 `next:` 줄에 다음에 할 일이 나옵니다. AI CLI 호출이 오류로 끝나는 일이 반복되면 `transport`로 멈춥니다. 네트워크 오류만이 아니라 0이 아닌 종료 코드나 신호로 끝난 호출이 모두 해당합니다. 원인을 고친 뒤에 `resume`하면 같은 worktree에서 이어 갑니다. 호출 상한이나 실행 전체의 시간 상한에 닿으면 `maxAgentCalls`나 `runTimeoutSeconds`로 멈추며, 이어 가는 방법은 아래 「승인과 호출 상한」에 있습니다. `FAILED`나 `CANCELLED`로 끝난 실행은 재개되지 않으므로 새 계획을 만듭니다. 모든 명령에 `--json`을 붙일 수 있습니다.

### 승인과 호출 상한

- `plan`, `run`, `resume`은 시작하기 전에 실행할 명령, 대상 저장소, 호출 상한을 보여 주고 확인을 받습니다. `run`과 `resume`은 단계, 쓰기 경로, 검사도 함께 보여 줍니다.
- 터미널이 없는 곳에서 `--yes` 없이 실행하면 종료 코드 3으로 멈춥니다. 이때 AI CLI, 준비 명령, 검사는 시작되지 않습니다.
- `--yes`는 이 확인을 건너뜁니다. 표시되는 내용을 먼저 확인한 뒤에 붙입니다.
- 호출 상한 `limits.maxAgentCalls`(기본값 20)는 AI CLI를 실행한 횟수입니다. 한 번의 실행 안에서 일어나는 모델 요청, 토큰, 금액의 상한이 아닙니다.
- 시간 상한은 호출마다 `limits.stepTimeoutSeconds`(기본값 900초), 실행 전체에 `limits.runTimeoutSeconds`(기본값 3600초)입니다.
- `limits.maxAgentCalls`나 `limits.runTimeoutSeconds`에 닿으면 실행은 `BLOCKED`로 멈추고 종료 코드는 3입니다. 남은 단계를 확인한 뒤, 이어 가려면 더할 값을 명시해서 `workflow resume <run-id> --add-agent-calls <n> --add-seconds <n>`으로 재개합니다. 두 인자는 1 이상의 정수이며 필요한 것만 써도 됩니다.
  - 더한 값은 정책의 상한에 더해지고, 여러 번 승인하면 누적됩니다. 정책과 계획은 바뀌지 않으며, 승인한 값은 실행 기록에 `budget.extended` 이벤트로 남습니다. 재개한 실행은 같은 worktree에서 이미 끝난 단계를 다시 하지 않고 이어 갑니다.
  - 확인 화면은 이번에 더하는 값, 지금까지 더한 값, 더한 뒤에 남는 값을 보여 줍니다. `status`와 `report`는 `agent calls 5/4+1`처럼 정책의 상한과 더한 값을 나누어 보여 줍니다.
  - 더할 값 없이 `resume`하거나 더한 값이 모자라면 AI CLI를 호출하지 않고 종료 코드 2로 끝나며, 필요한 인자를 알려 줍니다. 시간은 이미 상한을 넘겨 쓴 초보다 많이 더해야 합니다.
  - agent-layers는 상한을 스스로 늘리지 않습니다. 두 인자는 이 두 상한에 닿아 멈춘 실행의 `resume`에만 쓸 수 있고, `workflow run`에는 쓸 수 없습니다.
  - 같은 실패의 반복(`same-failure`), 수정 횟수 소진(`repair-limit`), 정책 위반(`policy-violation`)은 `FAILED`로 끝나며 재개되지 않습니다. 이 기능이 없는 버전에서 상한에 닿아 `FAILED`로 끝난 실행도 재개되지 않습니다.
  - 이 재개는 모의 CLI 프로세스로만 시험했습니다.
- `limits.maxBlockedRulings`는 선택 항목이며, 정하지 않으면 0입니다. Coder가 `blocked`로 멈췄을 때 그 멈춤이 필요한지 판정하는 호출을 한 실행에서 몇 번까지 할지 정합니다. 판정은 파일을 고치지 않는 `arbiter` 역할이 맡고, Planner의 명령으로 AI CLI를 1번 실행하므로 `maxAgentCalls`에 포함됩니다.
  - 판정이 `completed`이고 그 단계의 검사가 모두 통과하면 실행을 이어 갑니다.
  - 판정이 `needs_changes`이면 수정 시도 1번을 써서 Coder를 다시 호출합니다.
  - 판정이 `blocked`이거나, 판정 결과가 올바른 형식이 아니거나, 검사가 실패한 상태의 `completed`이면 `BLOCKED`로 멈춥니다. 판정 기록은 `artifacts/ruling-*.json`에 남습니다.
  - 이 값이 0이면 Coder가 `blocked`를 반환하는 즉시 `BLOCKED`로 멈춥니다. `run`과 `resume`의 확인 화면은 이 값이 1 이상일 때 함께 보여 줍니다.
  - 이 판정은 모의 CLI 프로세스로만 시험했습니다.
- `limits.maxScopeWidenings`는 선택 항목이며, 정하지 않으면 0입니다. `maxBlockedRulings`가 1 이상일 때만 쓸 수 있고, `maxBlockedRulings`가 0이면 정책을 거부하고 종료 코드 2로 끝납니다.
  - Coder가 `blocked`로 멈췄고, 그 단계의 검사를 통과하려면 같은 계획의 다른 단계가 고칠 수 있는 파일을 고쳐야 하면, `arbiter`가 그 파일을 멈춘 단계의 쓰기 범위에 더하라고 판정할 수 있습니다. 이 값은 한 실행에서 그런 판정을 몇 번까지 받아들일지 정합니다.
  - 받아들이면 수정 시도 1번을 써서 Coder를 다시 호출합니다. 계획 파일과 정책의 쓰기 경로는 바뀌지 않습니다.
  - 계획의 어느 단계에도 없는 경로, 보호 경로, 검사의 `inputs`에 속한 경로는 더하지 않고 `BLOCKED`로 멈춥니다. 수정 시도나 이 한도가 남지 않았을 때와 `review-fix`에서도 같습니다. 이유는 그 단계의 마지막 오류에 남습니다.
  - 더한 경로는 `workflow status`와 `workflow report`의 단계 정보, `artifacts/ruling-*.json`에 남습니다. `run`과 `resume`의 확인 화면은 이 값이 1 이상일 때 함께 보여 줍니다.
  - 이 조정은 모의 CLI 프로세스로만 시험했습니다.
- `plan`은 Planner를 호출하기 전에, 임시 worktree에서 준비 명령과 모든 검사를 기준 커밋 상태로 한 번 실행합니다. 사용자 권한으로 실행됩니다. 그 전에 작업자에게 넘길 AI CLI 설정 폴더를 보여 주고, Windows에서는 worktree 폴더와 가장 긴 추적 파일 경로의 길이, `LongPathsEnabled`와 `core.longpaths` 설정을 보여 줍니다. 두 길이의 합이 260자에 닿으면 경고합니다.
- `limits.maxEnvironmentRepairs`는 선택 항목이며, 정하지 않으면 2입니다. 준비 명령이나 검사가 정책이 기대한 결과를 내지 않으면, `environment` 역할이 Coder의 명령으로 AI CLI를 실행해 그 명령이 가진 권한 안에서 환경을 고칩니다. 복구 1번은 `maxAgentCalls`에 포함됩니다.
  - 복구가 끝날 때마다 worktree를 git이 무시하는 파일까지 기준 커밋 상태로 되돌리고, 준비 명령과 검사를 다시 실행합니다. 실행은 새 worktree에서 시작하므로 worktree 안에서 고친 것은 남지 않습니다.
  - 기대한 결과가 나오면 Planner를 호출합니다.
  - 복구가 `blocked`를 반환하거나, 결과가 올바른 형식이 아니거나, 복구 횟수를 다 쓰면 실행을 만들지 않고 종료 코드 3으로 끝납니다. 출력에는 실패한 명령과 마지막 답이 나옵니다. 예를 들어 관리자 권한이 필요한 설정이나 정책에 빠진 준비 명령을 알려 줍니다.
  - 이 값이 0이면 AI CLI를 호출하지 않고 첫 실패에서 멈춥니다.
  - 이 복구는 모의 CLI 프로세스로만 시험했습니다.
- `limits.maxResultRepairs`는 선택 항목이며, 정하지 않으면 1입니다. Coder, Reviewer, Auditor의 AI CLI가 0으로 끝났지만 프로그램이 읽을 수 있는 역할 결과를 출력하지 않았을 때, 그 답변을 보내고 결과만 다시 요청하는 횟수를 역할 호출 1번마다 정합니다. 다시 요청할 때마다 AI CLI를 1번 실행하므로 `maxAgentCalls`에 포함됩니다.
  - 다시 요청할 때는 역할 지시문과 원래 요청의 다른 필드를 보내지 않습니다. 결과 형식, 역할 이름, 단계 ID, 시도 번호, 읽지 못한 답변만 보냅니다.
  - 답변은 줄 단위로 나누어 마지막 65536자까지만 보내고, 비밀값처럼 보이는 줄은 가려서 보냅니다.
  - 빈 답변과, JSON으로 읽었지만 결과 형식이 틀린 답변은 다시 요청하지 않습니다. 이때와 다시 요청한 답변도 읽지 못했을 때는 `BLOCKED`(`invalid-result`)로 멈추며, 재개되지 않습니다.
  - Planner, `environment`, `arbiter`의 답변에는 이 값을 쓰지 않습니다. `arbiter`의 답변을 읽지 못하면 `maxBlockedRulings` 항목에 적은 대로 올바르지 않은 판정으로 처리합니다.
  - 다시 요청한 호출이 파일을 바꾸면 `FAILED`(`policy-violation`)로 멈추고, 위반 기록에 `result-repair-changed-files`가 남습니다. 다시 요청한 호출이 중단된 실행을 재개할 때도 파일이 바뀌었는지 먼저 검사합니다.
  - 다시 요청하기 전에 `maxAgentCalls`나 `runTimeoutSeconds`에 닿으면 다른 호출처럼 `BLOCKED`로 멈춥니다. 더할 값을 정해 재개하면 그 단계의 새 시도부터 이어 갑니다. 다만 Reviewer·Auditor의 지적이나 실패한 필수 검사를 고치는 `review-fix`는 새 시도를 시작하지 않고, 멈춘 시도를 같은 시도 번호로 처음부터 다시 합니다.
  - 읽지 못한 답변은 `artifacts/result-unreadable-*.json`에 남습니다. 실행 기록에는 `result.unreadable` 이벤트가 남고, 다시 요청한 호출의 `call.*` 이벤트에는 `resultRepair`가 붙습니다.
  - 정책에 이 값이 없으면 1이 적용되므로, 이전 버전으로 만든 실행을 이 버전으로 재개할 때도 다시 요청합니다.
  - 이 값이 0이면 다시 요청하지 않고 첫 답변에서 `BLOCKED`(`invalid-result`)로 멈춥니다.
  - 이 재요청은 모의 CLI 프로세스로만 시험했습니다.

### 정책 파일

예시 파일의 주석에 `setup`, `baseline`, `inputs`, `failedTestPattern`의 사용법이 있습니다. 아래 내용을 먼저 확인합니다.

- `provider`의 명령은 지시문을 stdin으로 받고 최종 메시지를 stdout으로 출력해야 합니다. 플래그는 그 CLI에 속하고 버전에 따라 바뀔 수 있으므로, CLI의 `--help`로 확인합니다.
- Windows에서는 `.cmd` 파일을 셸 없이 시작할 수 없어서 `plan`이 종료 코드 2로 거부합니다. npm으로 설치한 `codex`와 `npm` 자체가 여기에 해당하므로, 예시 파일을 그대로 쓰면 거부됩니다. `provider`는 `"command": "node"`로 쓰고, 그 패키지의 bin 스크립트 경로를 각 `args` 목록의 첫 항목으로 적습니다. `checks`와 `setup`의 `npm`도 같은 방식으로 바꾸거나, 시험이면 `"command": "node"`와 `"args": ["--test"]`처럼 테스트 실행기를 직접 적습니다.
- 비밀값은 정책 파일에 적지 않습니다. 자식 프로세스에 넘길 환경 변수의 이름만 `provider.env`에 적습니다.
- AI CLI의 설정 폴더를 정하는 환경 변수(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `COPILOT_HOME`, `KIMI_CODE_HOME`, `GROK_HOME`)는 목록에 적지 않아도 넘깁니다. 이 변수로 계정을 바꿔 쓰면, 작업자와 `setup`, `checks`는 실행을 시작한 셸과 같은 설정 폴더를 씁니다.
- `worktreeRoot`는 선택 항목입니다. `plan`과 `run`이 worktree를 만들 폴더를 정하며, 그 안에 실행 ID(36자) 이름의 폴더가 하나씩 생깁니다. 정하지 않으면 `~/.agent-layers/worktrees`에 만듭니다.
  - Windows에서 `C:/wt`처럼 짧은 폴더를 정하면, 빌드가 worktree 안에 만드는 긴 경로를 260자 아래로 줄일 수 있습니다.
  - 저장소 밖의 절대 경로여야 하고, 링크나 정션이 아닌 실제 폴더여야 합니다. 저장소 안의 폴더를 정하면 `plan`이 종료 코드 2로 거부합니다.
  - 실행은 계획할 때의 폴더를 계속 씁니다. `worktreeRoot`가 없는 정책은 정책 해시가 예전과 같으므로, 이미 계획한 실행도 그대로 이어서 쓸 수 있습니다.

⚠️ Codex 예시의 `-c approval_policy=never`를 지우지 마십시오. 사용자 설정에 따라 승인받지 않은 보조 모델이 샌드박스 밖 실행을 승인할 수 있습니다.

### 결과 확인

- `SUCCEEDED`는 프로그램의 검사와 검토 조건을 통과했다는 뜻입니다. 사용자가 원한 결과와 완전히 일치한다는 뜻은 아닙니다.
- 실행이 끝나도 대상 저장소는 바뀌지 않습니다. 코드는 `report`의 `worktree:` 줄에 나오는 폴더에만 있으므로, 필요한 변경을 직접 가져와 커밋합니다.
- worktree는 자동으로 지워지지 않습니다. 변경을 가져온 뒤에 `git worktree remove --force <worktree>`로 지웁니다.

⚠️ `--force` 삭제는 가져오지 않은 변경까지 지웁니다. 지운 코드는 복구할 수 없습니다.

### 터미널에서 실행 보기

`agent-layers board`는 workflow 실행과 [relay 작업](#실행-중인-작업-지켜보기)을 터미널에 그려 보여 줍니다. 저장된 기록을 읽기만 하며 실행을 바꾸지 않습니다.

```sh
agent-layers board
agent-layers board <run-id> --private
agent-layers board --all
agent-layers board --once
agent-layers board <run-id> --open
```

- 단계는 plan, prepare, code, check, review, audit입니다. 단계마다 상태, 걸린 시간, 다시 한 횟수(`loop`)가 나옵니다.
- 상태 옆의 `12-29 14:47` 같은 시각은 workflow 실행을 시작했거나 relay 작업을 보낸 때이고, 그 옆은 걸린 시간입니다. 시각은 보드를 연 PC의 시간대로 나옵니다. relay 작업 번호에 들어 있는 시각은 UTC라서 이와 다릅니다.
- 고른 실행의 현재 단계에는 작은 캐릭터가 서서 지금 하는 일을 보여 줍니다. 모양과 색은 정책에 적힌 모델의 회사(Claude, Codex, Grok, Gemini)를 따르고, AI를 쓰지 않는 준비와 검사 단계에는 `Checkbot`이 섭니다. 계획을 만드는 동안에는 정책을 아직 읽을 수 없어 첫 도구 기록이 나올 때까지 `AI`로 보입니다. 도구별 동작은 아래의 도구 기록이 있을 때만 나옵니다. 256색, 70칸, 24줄(상세 화면은 30줄) 이상인 터미널에서 보입니다.
- 위·아래 키로 실행을 고르고, Enter로 도구 호출까지 나오는 상세 화면을 엽니다. 왼쪽·오른쪽 키는 탭을 바꾸고, Esc는 돌아가고, `q`는 끝냅니다.
- 기본 화면에는 AI의 회사와 도구 종류, 성공 여부, 시간만 나옵니다. `--private`을 붙이면 도구 이름과, 비밀값처럼 보이는 부분을 가린 명령·파일 이름, 마지막 오류가 나옵니다. 모든 비밀값을 가린다고 보장하지 않으므로 화면을 공유할 때는 붙이지 않습니다.
- `--open`은 새 터미널 창에 화면을 엽니다. Windows에서만 되며, 다른 환경에서는 직접 실행할 명령을 알려 줍니다. `workflow run`과 `resume`은 시작을 확인하기 전에 이 명령들을 출력합니다.
- 24시간 넘게 갱신되지 않은 workflow 실행과 relay 작업은 목록에서 숨기고, 숨긴 건수를 위쪽에 `hidden`으로 보여 줍니다. 숨긴 기록은 위쪽의 `stopped`, `cost` 같은 집계에도 들어가지 않습니다. 실행 중이거나 계획 중인 것은 숨기지 않습니다. 숨기기만 하고 기록은 지우지 않으므로, `--all`을 붙이면 모두 보이고 `board <run-id>`로 바로 열 수도 있습니다.
- `--once`는 한 번 출력하고 끝냅니다. `--json`은 JSON으로 출력하며, 오래된 기록도 숨기지 않습니다.
- workflow 실행과 relay 작업을 각각 최근 20건까지 읽습니다. `--limit <n>`으로 바꾸고, `--all`만 붙이면 제한이 없습니다.
- `no tool records`는 도구를 쓰지 않았거나 기록이 없다는 뜻입니다. 둘은 구분되지 않습니다.
- 도구에 붙는 `no-result`는 거부된 도구처럼 끝난 기록이 없다는 뜻입니다. 같은 AI 응답에서 함께 부른 도구가 모두 끝나면 나옵니다.
- 정책에 `worktreeRoot`를 처음 쓸 때는 `--worktree-root <폴더>`를 붙여야 그 폴더의 계획 중 상태가 보입니다.
- 중단과 재개 버튼은 없습니다. 상세 화면에 나오는 명령을 복사해서 실행합니다.
- `PLAN FAILED`는 보드를 켜 둔 동안 실패한 계획에만 나옵니다. 계획 프로세스가 강제로 끝나면 폴더가 남아 계속 `PLANNING`으로 보이며, 30분이 지나면 확인하라는 표시가 붙습니다.

Claude Code와 Codex의 도구 호출은 따로 설정하지 않아도 기록됩니다. `workflow plan`, `run`, `resume`이 이 AI들을 실행할 때 그 호출에만 hook을 붙입니다. Claude Code에는 hook만 든 플러그인 폴더를 `--plugin-dir`로, Codex에는 hook 설정을 `-c`로 붙입니다.

- 정책의 `args`와 사용자의 Claude Code·Codex 설정은 바꾸지 않습니다. Claude Code 정책에 `--settings`가 있어도 그 설정과 hook은 그대로 적용됩니다. 이미 만든 계획에도 적용됩니다.
- hook은 도구 이름, 시각, 가린 요약을 `~/.agent-layers/board/tools/`에 남기고, 도구가 출력한 내용은 남기지 않습니다. 이 기록은 자동으로 지워지지 않습니다.
- 기록하지 않으려면 `plan`, `run`, `resume`에 각각 `--no-board`를 붙입니다.
- Claude Code는 정책의 `command`가 `claude`를 직접 실행하지 않거나, 버전이 2.1.119보다 낮거나, `--bare`나 `--safe-mode`를 쓰면 붙이지 않습니다. 설정에 `disableAllHooks`가 있으면 기록되지 않습니다.
- 회사 관리 설정이 `--plugin-dir`를 막아 Claude Code가 시작되지 않으면 `--no-board`를 붙입니다.
- Codex는 검토하지 않은 hook을 실행하지 않으므로, agent-layers가 보드의 hook만 그 호출에서 신뢰한다고 표시합니다. 이 표시는 Codex 설정에 저장되지 않고 다른 hook에는 적용되지 않습니다. 시작할 때 `codex app-server`에 hook 목록을 한 번 묻습니다. AI 호출은 아닙니다.
- Codex에서는 도구를 하나 쓸 때마다 시간이 더 걸립니다. Windows PC 한 대에서 잰 값은 약 0.6~0.7초입니다.
- Codex는 명령이 실패했는지 hook에 알려 주지 않으므로 끝난 도구를 `ended`(결과 모름)로 표시합니다. 걸린 시간에는 hook이 쓴 시간이 섞입니다. 거부된 도구는 그 AI 호출이 끝난 뒤에 `no-result`로 바뀝니다.
- 정책의 `command`가 `codex`도 아니고 `node`와 `codex.js`도 아니거나, `args`에 `-c hooks...`처럼 hook 설정이 이미 있으면 Codex에 붙이지 않고 이유를 알립니다.

Grok, Antigravity(`agy`), Gemini CLI의 도구 호출은 기록하지 않습니다. 사용자의 설정을 바꾸지 않고 한 호출에만 hook을 붙이는 방법을 찾지 못했기 때문이며, 시작할 때 이 이유를 알립니다. hook 기록이 없는 실행은 Claude Code가 이 PC에 남긴 세션 기록에서 읽습니다. 세션 기록은 Claude Code의 내부 형식이라 버전이 바뀌면 읽지 못할 수 있습니다.

### 보장하지 않는 범위

`workflow report`가 출력하는 `not guaranteed` 목록과 같은 내용입니다.

| 항목 | 내용 |
| --- | --- |
| 격리 | 샌드박스는 AI CLI와 정책에 맡깁니다. 준비 명령과 검사는 사용자 권한으로 실행됩니다 |
| 쓰기 범위 | 호출마다 끝난 뒤에 검사하며, 미리 막지 않습니다. 앞 단계의 경로와 git이 무시하는 파일은 세지 않습니다 |
| 프로세스 | 세션을 벗어난 프로세스는 실행이 끝나거나, 취소되거나, 재개될 때 찾지 못합니다 |
| AI CLI 설정 | CLI가 자기 전역 설정에 만든 변경은 정리하지 않습니다 |
| 모델과 사용량 | 기록하지 않습니다. 호출 수와 활성 시간만 셉니다 |
| 결과 patch | 비밀값처럼 보이는 줄을 가린 기록입니다. 변경은 worktree에서 가져옵니다 |

### 지원 환경

Node.js는 18.17 이상이 필요합니다. 운영체제에 따라 실행을 막지는 않지만, 중단했을 때의 동작은 운영체제마다 다릅니다.

| 운영체제 | 실행한 기록 | Ctrl+C, `workflow cancel` | 중단된 실행의 재개 |
| --- | --- | --- | --- |
| Linux | 전체 시험, 패키지 설치, 실제 AI CLI로 실행 1건(Codex CLI) | `CANCELLED`, 종료 코드 130. 자손 프로세스까지 끝냅니다 | 관리 프로세스가 강제 종료되면 남은 자식을 자동으로 끝내지 않고 재개를 막습니다. 그 프로세스를 끝낸 뒤 다시 `resume`합니다 |
| Windows | 전체 시험, 실제 AI CLI로 실행 5건(Codex CLI 3건, Claude Code 2건) | `INTERRUPTED`, 종료 코드 3. `taskkill /T /F`로 자손까지 끝내지만 종료를 확인하지 못합니다. 먼저 끝난 프로세스의 자손은 찾지 못합니다 | `process-unconfirmed`로 멈추고 재개되지 않습니다. 새 계획이 필요합니다 |
| macOS | 실행한 기록이 없습니다 | Linux가 아닌 OS로 분류되므로 코드상 `INTERRUPTED`, 종료 코드 3으로 끝나고 직접 실행한 자식만 끝냅니다. 실행으로 확인하지 않았습니다 | 코드상 Windows와 같습니다. 실행으로 확인하지 않았습니다 |

위 표의 중단은 프로세스를 하나라도 시작한 뒤의 경우입니다. 프로세스를 시작하기 전에 취소하면 어느 운영체제에서든 `CANCELLED`, 종료 코드 130으로 끝납니다.

### 종료 코드

workflow 명령의 종료 코드는 다른 agent-layers 명령과 뜻이 다릅니다. 다른 명령은 잘못된 입력에도 대부분 1을 돌려주고, 2는 알 수 없는 명령에만 씁니다. 스크립트에서 종료 코드를 볼 때는 이 차이를 구분합니다.

| 코드 | 뜻 | 예 |
| --- | --- | --- |
| 0 | 완료 또는 정상 조회 | `SUCCEEDED`. `status`와 `report`는 실행이 실패했어도 조회에 성공하면 0입니다 |
| 1 | 실행 실패 | `FAILED` |
| 2 | 잘못된 입력 또는 실행할 수 없는 상태 | 잘못된 옵션, 커밋하지 않은 변경, 이미 끝난 실행의 `resume`, 상한에 닿은 실행을 더할 값 없이 `resume` |
| 3 | 사람의 입력, 승인, 복구를 기다림 | `BLOCKED`, `INTERRUPTED`, 터미널 없이 `--yes`를 주지 않은 경우, 다른 프로세스가 진행 중인 실행, 사람이 환경을 고쳐야 하는 `plan` |
| 130 | 취소 | `CANCELLED` |

---
---

## 다른 PC의 AI에게 작업 맡기기 (preview)

`agent-layers relay`는 다른 PC에 설치된 AI에게 SSH로 프롬프트를 보내고 답변을 받아 출력합니다. 주고받을 때마다 내용을 복사하거나 commit, push, pull을 할 필요가 없습니다. PC 한 대에서 AI 도구의 서브에이전트만으로 충분하면 사용하지 않아도 됩니다.

### 연결하기

받는 PC에는 SSH 서버, git, Node.js 18.17 이상, 로그인한 AI가 있어야 합니다. agent-layers는 설치하지 않아도 됩니다. Codex가 아닌 AI에게 맡기려면 Linux와 bubblewrap(`sudo apt install bubblewrap`)도 필요합니다. [받을 수 있는 AI](#받을-수-있는-ai)를 확인하십시오.

1. 보내는 PC에서 `agent-layers relay add linux --host <계정>@<주소>`를 실행합니다. relay 전용 키를 만들고, 받는 PC에 붙여 넣을 한 줄을 출력합니다.
2. 받는 PC의 터미널에 그 한 줄을 붙여 넣습니다.
3. 1번 명령을 다시 실행합니다. git을 확인하고 그 PC에서 찾은 AI를 보여 준 뒤 `linux`라는 이름으로 등록합니다. 찾지 못한 AI는 `--agents claude=<경로>`처럼 경로를 알려 줍니다.

> 이 키를 가진 사람은 받는 PC에서 그 계정으로 모든 명령을 실행할 수 있습니다. 직접 관리하는 PC에만 등록하십시오. 등록을 취소하려면 받는 PC의 `~/.ssh/authorized_keys`에서 `agent-layers-relay`로 끝나는 줄을 지웁니다.

### 보내고 받기

| 하는 일 | 명령 |
| --- | --- |
| 질문하고 답변 받기 | `agent-layers relay send linux "질문"` |
| 맡길 AI 고르기 (`--agent`를 생략하면 Codex) | `agent-layers relay send linux --agent claude "질문"` |
| 긴 프롬프트를 파일로 보내기 | `agent-layers relay send linux --prompt-file prompt.md` |
| 내 저장소의 마지막 커밋을 기준으로 코드 읽기 | `agent-layers relay send linux --repo work/my-repo "질문"` |
| 코드 수정까지 맡기기 | `agent-layers relay send linux --repo work/my-repo --write "작업"` |
| 같은 대화와 코드에서 이어 가기 | `agent-layers relay send linux --continue <작업 번호> [--write] "다음 작업"` |
| 바뀐 코드 보기 / 내 저장소에 적용하기 | `agent-layers relay patch <작업 번호>` / `--apply` 추가 |
| 기다리지 않고 보낸 뒤 나중에 받기 | `send`에 `--no-wait` 추가, 이후 `agent-layers relay result <작업 번호>` |
| 중단하기 / 받는 PC의 작업 파일 지우기 | `agent-layers relay cancel <작업 번호>` / `agent-layers relay clean <작업 번호>` |

- 여러 줄이거나 따옴표가 있는 프롬프트는 UTF-8 파일로 저장해 `--prompt-file`로 보냅니다. Windows PowerShell 5.1에서는 명령 인자의 큰따옴표와 파이프로 보낸 한글이 바뀔 수 있습니다.
- `--repo`와 `--dir`에는 받는 PC의 폴더를 홈 폴더 기준 상대 경로로 적습니다. Git Bash는 `/`로 시작하는 경로를 Windows 경로로 바꾸므로 상대 경로가 안전합니다.
- `--repo` 작업은 내 저장소 안에서 실행합니다. 받는 PC에 없는 커밋은 함께 보내므로 push하지 않아도 됩니다. 커밋하지 않은 변경은 보내지 않습니다.
- `--write`가 없으면 파일을 고칠 수 없습니다. `--write`를 붙여도 받는 PC의 원래 폴더가 아니라 별도 worktree에서 수정합니다. 이어 갈 때도 수정이 필요하면 `--write`를 다시 붙입니다. 이어 가는 작업은 항상 같은 AI가 맡습니다.
- 이어 간 작업의 `patch`에는 첫 작업부터 바뀐 내용이 모두 들어 있습니다. 앞 작업의 변경을 이미 적용했으면 `--last`를 붙입니다.
- relay는 commit, push, merge를 하지 않습니다. `--apply`도 작업 폴더의 파일만 바꿉니다. 변경을 적용하는 동안에는 편집기에서 같은 파일을 저장하지 마십시오. `git apply`를 직접 실행할 때와 마찬가지로, 그 순간에 저장한 내용은 덮어써질 수 있습니다. git이 도중에 멈추면 모든 파일을 원래대로 되돌리고, 그사이 편집기가 같은 파일에 저장했을 경우에 대비해 되돌리기 직전의 내용을 `~/.agent-layers/relay/backup/`에 보관합니다. 되돌리지 못한 파일이 있으면 이전 내용도 그 폴더에 있습니다. relay는 폴더 경로를 알려 주며, 이 사본을 스스로 지우지 않습니다.
- `.gitignore`에 걸리는 파일은 변경 내용에 들어가지 않습니다. 같은 대화의 앞 작업이 이미 보낸 파일은 계속 들어갑니다.
- `clean`은 이어진 대화 전체를 지웁니다. 지정한 작업과 그 앞뒤로 이어진 작업의 답변과 변경 내용이 모두 지워지므로, 필요한 변경은 먼저 받습니다. 받는 PC에 더는 연결할 수 없으면 `clean <작업 번호> --local`로 이 PC의 기록만 지웁니다.
- 연결이 끊겨도 작업은 계속되며, 다시 연결해 결과를 받습니다. 같은 프롬프트를 두 번 보내지 않습니다.
- 작업은 기본 60분이 지나면 중단됩니다. `--max-minutes`로 바꿉니다.
- 프롬프트와 답변은 받는 PC의 `~/.agent-layers/relay/jobs/`에 `clean`을 실행할 때까지 남습니다. 프롬프트에 비밀값을 넣지 마십시오.
- 실행 중인 AI에 추가 지시를 보낼 수는 없습니다. 끝난 뒤 `--continue`로 이어 갑니다.

### 실행 중인 작업 지켜보기

보내는 PC의 다른 터미널에서 `agent-layers board`를 엽니다. relay 작업의 상태, 걸린 시간, 마지막 도구의 종류가 나오고, 고른 작업에는 그 AI의 캐릭터가 섭니다. Enter를 누르면 실행한 명령, 파일 수정, AI의 설명이 순서대로 나옵니다. 실패한 명령은 `failed`로 표시됩니다.

- 보드의 다른 항목처럼 이름은 숨깁니다. `--private`을 붙이면 PC 이름, 프롬프트 첫 줄, AI의 설명, 명령이 나오며 비밀값처럼 보이는 부분은 가립니다.
- 새 소식은 이 PC에서 `send`나 `result`가 기다리는 동안에만 들어옵니다. `send --no-wait`로 보냈으면 `result`를 실행합니다. 30초 동안 소식이 없으면 `NOT WATCHED`로 표시되며, 받는 PC에서는 계속 실행 중일 수 있습니다. 나중에 `result`를 실행하면 놓친 내용도 채워집니다.
- 터미널에서 직접 `send`나 `result`를 실행하면 같은 소식이 짧은 줄로도 나옵니다. AI 도구가 실행하거나 `--json`을 붙이면 답변만 나옵니다.
- 명령이 출력한 내용은 보드로 보내지 않습니다. 가린 진행 기록은 보내는 PC의 `~/.agent-layers/relay/jobs/`에 `clean`을 실행할 때까지 남습니다.
- 0.1.13으로 시작한 작업은 진행 내용이 나오지 않습니다.

### 종료 코드

| 종료 코드 | 뜻 |
| --- | --- |
| 0 | 완료 |
| 1 | 작업 실패, 중단, 시간 초과 또는 거부된 요청 |
| 2 | 잘못된 입력 |
| 3 | 사용자가 할 일이 있거나(`add`), 작업이 아직 실행 중임(`result --no-wait`) |
| 4 | 연결 실패. 접수된 작업은 계속 실행됨 |

### 받을 수 있는 AI

| 상태 | AI (`--agent` 이름) |
| --- | --- |
| Windows에서 Linux로 보내 수정, 이어 가기, 취소, 쓰기 제한까지 실제로 확인함 | Codex(`codex`), Claude Code(`claude`), Antigravity CLI(`antigravity`), Grok Build(`grok`) |
| 공식 문서를 따라 구현했고, 받는 쪽으로 실행해 보지는 않음 | Gemini CLI(`gemini`), GitHub Copilot CLI(`copilot`), Cursor CLI(`cursor`), OpenCode(`opencode`), Junie(`junie`), Kiro CLI(`kiro`), Amp(`amp`), Factory Droid(`factory`), Devin CLI(`devin`), Qwen Code(`qwen`), Cline(`cline`), Goose(`goose`), Kimi Code(`kimi`) |
| 프롬프트 하나에 답하고 끝나는 명령이 없어 받을 수 없음 | Zed(`zed`) |

- Codex는 자체 샌드박스에서 실행합니다. 나머지 AI는 모두 bubblewrap 안에서 실행하며, `~/.claude` 같은 자기 상태 폴더와 `--write`를 붙였을 때의 worktree에만 쓸 수 있습니다. bubblewrap이 동작하지 않으면 제한 없이 실행하지 않고 작업을 거부합니다.
- bubblewrap 안에서는 `~/.ssh`, `~/.gnupg`, `~/.config/gh`와 git 비밀번호가 저장된 파일이 보이지 않으므로 그 정보로 push할 수 없습니다. 네트워크는 사용할 수 있고 다른 파일은 읽을 수 있습니다.
- relay는 AI의 자체 확인 절차를 끄는 옵션을 쓰지 않습니다. 그 AI의 설정 때문에 명령이 거부되면 답변에 나오므로, 받는 PC의 그 AI 설정에서 허용합니다.
- Kiro와 Devin은 대화 번호를 알려 주지 않아 `--continue`를 쓸 수 없습니다. Kiro, Devin, Junie, Factory Droid, Cline은 실행 중에 보드에 나오는 내용이 거의 없습니다.
- Cursor는 프롬프트를 명령 인자로 받습니다. 그 PC의 다른 사용자가 프로세스 목록에서 볼 수 있고, 길이는 100 KB까지입니다.

실제로 확인한 조합은 Windows에서 보내고 Linux에서 받는 경우이며, macOS와 Windows에서 받는 경우는 확인하지 않았습니다. 이 두 환경에서는 강제로 종료된 작업의 프로세스 번호를 다른 프로그램이 이어받으면 계속 실행 중으로 보일 수 있습니다.

# PART 4 — 점검과 문제 해결

## 점검 명령

아래 명령은 모두 읽기 전용이라 언제 실행해도 안전합니다. 문제가 생기면 `doctor`와 `status`부터 실행합니다.

| 명령 | 확인하는 것 | 쓰는 시점 |
| --- | --- | --- |
| `agent-layers doctor` | 설치된 에이전트, 설정 파일의 평문 비밀번호, 잘못된 위치에 들어간 설정, 규칙 파일 크기 | 처음 설치할 때, 동작이 이상할 때 |
| `agent-layers status` | agent-layers가 관리하는 파일 목록과, 적용한 뒤 바깥에서 바뀐 파일 | 설정 파일을 직접 고친 것 같을 때 |
| `agent-layers show` | 레이어별 규칙·스킬·MCP 서버·설정 키·파일과 받는 에이전트, 프로젝트 목록. `show <이름>`은 그 레이어만 자세히 보여 줍니다 | 설정 저장소에 무엇이 들어 있는지 한눈에 보고 싶을 때 |
| `agent-layers plan --diff` | 적용하면 바뀔 내용과 줄 단위 차이 | 적용하기 전에 항상 |
| `agent-layers validate` | 설정 저장소의 형식 오류, 평문 비밀값, 잘못된 스킬 이름, 모르는 대상 에이전트 이름 | 커밋하기 전 |
| `agent-layers secrets check` | 설정 저장소가 참조하는데 이 PC에 없는 비밀값 | 새 PC에 가져왔을 때 |
| `agent-layers agents` | 지원 에이전트별 설정 위치와 확인일 | 파일이 어디에 쓰이는지 궁금할 때 |

`plan` 결과의 표시는 다음과 같이 읽습니다.

| 표시 | 뜻 | 적용할 때 |
| --- | --- | --- |
| `create` | 새로 만듭니다 | 씁니다 |
| `update` | 고칩니다. 관리 블록 추가나 키 병합도 여기에 들어갑니다 | 씁니다 |
| `unchanged` | 이미 같습니다 | 아무것도 하지 않습니다 |
| `conflict` | agent-layers가 관리하지 않는 기존 내용과 겹칩니다 | `--force`를 주기 전에는 건너뜁니다 |
| `drift` | agent-layers가 쓴 뒤 바깥에서 바뀌었습니다 | `--force`를 주기 전에는 건너뜁니다 |
| `remove` | 원본에서 지운 항목을 정리합니다 | 지웁니다 |

- `--force`를 주면 원래 파일을 백업한 뒤 덮어씁니다.
- `plan` 결과 끝의 "Executable content"는 적용하면 내 권한으로 실행될 명령(MCP 서버, 스킬 스크립트, 상태 표시줄 등)입니다. 내가 아는 명령인지 확인합니다.
- 홈 폴더나 프로젝트 폴더에 그대로 복사하는 파일(`files/home/`, `files/project/`)도 이 목록에 `home file:`, `project file:`로 나옵니다. 시작 프로그램이나 셸 설정 파일처럼 확장자와 상관없이 실행될 수 있기 때문입니다.
- 설정 저장소 안의 링크(symlink, junction)는 대상이 같은 레이어 폴더 안의 파일일 때만 복사합니다. 레이어 밖이나 폴더를 가리키는 링크는 복사하지 않고 경고를 출력합니다.
- 프로젝트에서 출력 경로가 프로젝트 폴더 밖으로 이어지는 링크(symlink, junction)를 거치면, 그 출력은 `error`로 표시하고 쓰지 않습니다. 프로젝트 안을 가리키는 링크는 지금처럼 따라가서 씁니다.
- 출력에 섞인 제어 문자는 `\x1b`처럼 보이는 글자로 바꿔 출력합니다.
- `--diff` 출력에서 비밀번호·토큰 계열 값은 `***`로 가려집니다.

## 자주 묻는 질문

**`init`을 하면 이 PC의 설정이 설정 저장소에 들어가나요?**

아닙니다. `init`은 어느 저장소를 원본으로 쓸지 정하는 명령입니다. `--from` 없이 실행하면 예시만 들어 있는 템플릿을 만들고, `--from`을 주면 기존 저장소를 복제합니다. 이 PC의 기존 설정을 저장소로 가져오는 명령은 `agent-layers import`입니다.

- `import`는 가져올 파일 목록을 먼저 보여 주고, 확인을 받은 뒤 설정 저장소의 base 레이어에 씁니다.
- 홈 경로는 `{{home}}` 같은 변수로, 평문 비밀값은 `${secret:...}` 참조로 바뀝니다.
- 저장소에 같은 파일이 있으면 덮어쓰지 않습니다. 덮어쓰려면 `--overwrite`를 붙입니다.
- 가져온 뒤에는 중복된 내용과 고객사 정보를 직접 걸러 내고 커밋합니다.

**Claude에서만 쓰는 도구인가요?**

아닙니다. 터미널에서 따로 실행하는 프로그램이고, 18종 에이전트를 같은 저장소로 설정합니다. 슬래시 명령은 Claude와 Gemini에만, 서브에이전트는 Claude에만 변환됩니다.

**MCP를 붙이려면 항상 키체인을 설정해야 하나요?**

아닙니다. 비밀번호나 토큰을 설정에 넣어야 하는 서버만, 비밀값마다 PC에서 한 번씩 `secrets set`을 실행합니다. 비밀값이 없거나 브라우저 로그인으로 인증하는 서버에는 필요하지 않습니다.

**에이전트 설정 파일을 직접 고치면 어떻게 되나요?**

agent-layers가 쓴 부분을 고쳤다면 다음 적용 때 `drift`로 보고 건너뜁니다. 그 변경을 유지하려면 같은 내용을 설정 저장소에 옮기고, 버리려면 `apply --force`로 덮어씁니다. agent-layers가 쓰지 않은 부분은 자유롭게 고쳐도 됩니다.

**기존에 쓰던 규칙 파일이나 설정이 지워지나요?**

지워지지 않습니다. 규칙 파일에는 "Managed by agent-layers" 표시가 붙은 관리 블록만 추가하고, 설정 파일은 저장소에 적은 키만 병합합니다. 주석이 들어 있는 JSON 설정 파일은 `--force` 없이는 다시 쓰지 않습니다.

**프로젝트 저장소의 `AGENTS.md`와 내 base 규칙이 둘 다 적용되나요?**

에이전트가 둘 다 읽습니다. 두 규칙이 다를 때를 대비해 base 규칙에 "프로젝트 규칙이 다르게 정하면 프로젝트 규칙을 따른다"처럼 우선순위를 적어 둡니다. 겹치는 내용이 많으면 세션마다 쓰는 컨텍스트가 그만큼 늘어납니다.

**설정 저장소를 GitHub 대신 Google Drive 같은 폴더에 두어도 되나요?**

동작은 합니다. `agent-layers init <폴더>`로 등록하면 되고, 이때 `sync`는 pull을 건너뛰고 적용만 합니다. 다만 동기화 충돌로 생긴 사본 파일이 규칙으로 읽힐 수 있고 변경 이력도 남지 않아서, git 비공개 저장소를 권합니다.

**엔진은 어떻게 업데이트하나요?**

설치 명령을 다시 실행합니다. npm에 올라간 최신 버전으로 바뀝니다.

```text
npm install --global agent-layers
```

새 버전이 나왔는지는 `agent-layers doctor`로 확인합니다. Environment 표의 `agent-layers` 행에 설치된 버전과 npm 최신 버전이 표시되고, 새 버전이 있으면 Checks에 업데이트할 명령이 표시됩니다. 이 명령은 설치한 방식(npm, npx, 저장소 내려받기)에 맞춰 달라집니다. 최신 버전은 `npm view`로 조회하며, `--fast`를 붙이면 조회를 건너뜁니다.

## 되돌리기와 주의 사항

덮어쓰기 전에 항상 백업하므로, 적용한 내용은 대부분 되돌릴 수 있습니다. 예외는 `project purge`로 지운 에이전트 대화 기록입니다.

| 하고 싶은 일 | 방법 |
| --- | --- |
| 적용하기 전의 파일로 되돌리기 | `~/.agent-layers/backups/<날짜-시각>/`에서 원본을 복사합니다 |
| 규칙이나 스킬 하나 빼기 | 설정 저장소에서 지우고 `apply`합니다. 원본에서 지운 항목은 에이전트 설정에서도 정리됩니다 |
| 한 에이전트에서 모두 빼기 | `targets`에서 뺀 뒤 `apply --prune`을 실행합니다 |
| agent-layers가 에이전트용으로 쓴 내용 지우기 | `agent-layers uninstall`. 다른 내용은 남깁니다. 함께 남는 항목은 아래 표에 있습니다 |
| 엔진까지 제거하기 | `agent-layers uninstall` 뒤 `npm uninstall --global agent-layers` |
| 비밀값 지우기 | `agent-layers secrets delete <이름>` |

`uninstall`을 실행해도 아래 항목은 남습니다.

| 남는 항목 | 내용 |
| --- | --- |
| `~/.agent-layers/` | `state.json`, `backups/`, `workflows/`의 workflow 기록, `config.jsonc`, `source/`에 둔 설정 저장소입니다. `backups/`에는 `uninstall`이 지우기 전에 만든 사본도 들어갑니다 |
| TOML 설정 파일 (Codex, Grok, Kimi의 `config.toml`) | agent-layers가 값을 쓴 테이블의 빈 헤더(`[features]` 등)가 남습니다. 값은 지워집니다. 이 헤더 때문에 agent-layers가 새로 만든 파일도 남습니다 |
| 빈 폴더 | `.claude/skills`처럼 안의 파일만 지워지고 폴더는 남습니다 |
| 키체인의 비밀값 | `agent-layers secrets delete <이름>`으로 지웁니다 |

주의할 점입니다.

- 설정 저장소는 비공개로 둡니다. 업무 규칙과 프로젝트 이름이 들어갈 수 있습니다.
- 비밀번호나 토큰을 설정 저장소에 평문으로 적지 않습니다. 커밋 전에 `validate`로 검사합니다.
- `plan`의 "Executable content"에 모르는 명령이 있으면 적용하지 않습니다. 남이 만든 설정 저장소를 `extends`로 가져올 때 특히 확인합니다.
- 백업 폴더에는 덮어쓰기 전 설정 파일이 그대로 남습니다. 원래 파일에 평문 비밀번호가 있었다면 백업에도 남으므로, 확인이 끝나면 지웁니다.

⚠️ 키체인 방식으로 등록한 MCP 서버는 엔진을 제거하면 시작되지 않습니다. 엔진을 지우기 전에 `uninstall`로 등록을 먼저 정리합니다.

## 명령 한눈에 보기

읽기 전용 열이 "예"인 명령은 아무것도 쓰지 않으므로 언제든 실행해도 됩니다.

| 분류 | 명령 | 하는 일 | 읽기 전용 |
| --- | --- | --- | --- |
| 설치 | `npm install --global agent-layers` | 엔진을 설치하거나 최신으로 바꿉니다 | 아니요 |
| 설치 | `agent-layers init` | 템플릿으로 새 설정 저장소를 만들고 등록합니다. `--lang ko` 또는 `--lang en`으로 페르소나 파일의 언어를 정합니다 | 아니요 |
| 설치 | `agent-layers init --from <주소>` | 기존 설정 저장소를 복제하고 등록합니다 | 아니요 |
| 설치 | `agent-layers import --from claude,codex` | 이 PC의 기존 설정을 설정 저장소로 가져옵니다 | 아니요 |
| base | `agent-layers plan --diff` | 적용하면 바뀔 내용을 보여 줍니다 | 예 |
| base | `agent-layers apply` | base 레이어를 적용합니다 | 아니요 |
| base | `agent-layers sync` | 설정 저장소를 pull한 뒤 적용합니다 | 아니요 |
| base | `agent-layers status` | 관리 중인 파일과 바깥에서 바뀐 파일을 보여 줍니다 | 예 |
| base | `agent-layers show [이름]` | 레이어별 내용과 받는 에이전트를 보여 줍니다 | 예 |
| base | `agent-layers uninstall` | 에이전트용으로 쓴 파일, 블록, 키를 지웁니다. 남는 항목은 「되돌리기와 주의 사항」 절에 있습니다 | 아니요 |
| project | `agent-layers project init <이름> --mode private --remote <주소>` | 프로젝트 레이어를 만듭니다 | 아니요 |
| project | `agent-layers project list` | 프로젝트 레이어 목록을 보여 줍니다 | 예 |
| project | `agent-layers project detect` | 현재 폴더가 어느 프로젝트인지 보여 줍니다 | 예 |
| project | `agent-layers project plan --diff` | 프로젝트 레이어를 미리 봅니다 | 예 |
| project | `agent-layers project apply` | 프로젝트 레이어를 적용합니다 | 아니요 |
| project | `agent-layers project purge <이름>` | 프로젝트 레이어와 에이전트 기록을 지웁니다 | 아니요 |
| 비밀값 | `agent-layers secrets set <이름>` | 비밀값을 키체인에 저장합니다 | 아니요 |
| 비밀값 | `agent-layers secrets check` | 이 PC에 없는 비밀값을 보여 줍니다 | 예 |
| 비밀값 | `agent-layers secrets list` | 저장한 비밀값 이름을 보여 줍니다 | 예 |
| 비밀값 | `agent-layers secrets delete <이름>` | 비밀값을 지웁니다 | 아니요 |
| 점검 | `agent-layers doctor` | 에이전트와 위험한 설정을 점검합니다 | 예 |
| 점검 | `agent-layers validate` | 설정 저장소를 검사합니다 | 예 |
| 점검 | `agent-layers agents` | 지원 에이전트와 설정 위치를 보여 줍니다 | 예 |
| workflow (preview) | `agent-layers workflow plan --goal-file <파일> --config <파일>` | AI CLI로 계획을 만들고 실행 ID를 출력합니다 | 아니요 |
| workflow (preview) | `agent-layers workflow validate <run-id>` | 저장된 계획, 정책, 기록을 검사합니다 | 예 |
| workflow (preview) | `agent-layers workflow run <run-id>` | 별도 worktree에서 계획을 실행합니다 | 아니요 |
| workflow (preview) | `agent-layers workflow status <run-id>` | 단계 상태, 시도 횟수, 사용량을 보여 줍니다 | 예 |
| workflow (preview) | `agent-layers workflow report <run-id>` | 검사 결과, 산출물, 남은 단계, 보장하지 않는 범위를 보여 줍니다 | 예 |
| workflow (preview) | `agent-layers workflow resume <run-id>` | 멈춘 실행을 이어 갑니다 | 아니요 |
| workflow (preview) | `agent-layers workflow cancel <run-id>` | 진행 중인 실행에 중단을 요청하고 결과를 기다립니다 | 아니요 |
| workflow (preview) | `agent-layers board [run-id]` | workflow 실행과 relay 작업의 도구 호출을 터미널에 보여 줍니다 | 예 |
| relay (preview) | `agent-layers relay add <이름> --host <계정@주소>` | 다른 PC를 SSH로 연결하고 등록합니다 | 아니요 |
| relay (preview) | `agent-layers relay send <이름> "<프롬프트>"` | 다른 PC의 AI에게 작업을 보내고 답변을 받습니다 | 아니요 |
| relay (preview) | `agent-layers relay result <작업 번호>` | 보낸 작업의 결과를 받습니다 | 아니요 (진행 기록을 저장) |
| relay (preview) | `agent-layers relay patch <작업 번호>` | 바뀐 코드를 보여 줍니다. `--apply`를 붙이면 내 저장소에 적용합니다 | 예 (`--apply`, `--out` 제외) |
| relay (preview) | `agent-layers relay cancel <작업 번호>` / `clean <작업 번호>` | 작업을 중단하거나 작업 파일을 지웁니다 | 아니요 |
| relay (preview) | `agent-layers relay list` / `remove <이름>` | 등록한 PC와 보낸 작업을 보여 주거나 PC 등록을 지웁니다 | `list`만 예 |

여러 명령에서 함께 쓰는 옵션입니다.

| 옵션 | 뜻 |
| --- | --- |
| `--only a,b` / `--skip a,b` | 일부 에이전트에만 적용하거나 일부를 뺍니다 |
| `--yes` | 확인 질문 없이 진행합니다 |
| `--force` | 충돌하거나 바깥에서 바뀐 파일도 백업한 뒤 덮어씁니다 |
| `--source <폴더>` | 등록된 것 대신 다른 설정 저장소를 씁니다 |
| `--home <폴더>` | 홈 폴더를 바꿔서 시험합니다. 실제 설정을 건드리지 않고 연습할 때 씁니다 |
| `--json` / `--quiet` | JSON으로 출력 / 출력 줄이기 |
