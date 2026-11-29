<p align="center">
  <img src="docs/assets/readme/hero.svg" alt="Grafly — 터미널 에이전트를 위한 로컬 코드 컨텍스트 그래프" width="100%">
</p>

<p align="center">
  <a href="https://github.com/chan12392/grafly/actions/workflows/ci.yml"><img src="https://github.com/chan12392/grafly/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.12">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey" alt="Windows | Linux">
</p>

<p align="center">
  <a href="README.md">English</a> · <b>한국어</b> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#빠른-시작">빠른 시작</a> •
  <a href="#왜-grafly인가">왜 Grafly인가</a> •
  <a href="#벤치마크">벤치마크</a> •
  <a href="#명령어">명령어</a> •
  <a href="#에이전트-연동">에이전트 연동</a> •
  <a href="docs/REFERENCE.md">전체 레퍼런스(영문)</a>
</p>

---

**Grafly**는 저장소를 심볼·호출 관계·문서·PDF로 이루어진 로컬 그래프로 색인합니다.
그리고 코딩 에이전트가 늘 묻는 질문 — *이건 어디서 처리하지?*, *누가 이걸 호출하지?*,
*이 변경이 무엇을 깨뜨리지?* — 에 파일 전체 대신 순위가 매겨진 `file:line` 위치로 답합니다.

- **기본은 로컬.** 색인과 검색에 서버, 계정, API 키가 필요 없습니다.
- **토큰 절약.** 에이전트는 grep에 걸린 파일을 모두 읽는 대신 순위가 매겨진 발췌만 읽습니다.
- **정확한 구조.** `callers`, `blast`, `map`은 모델 추측이 아니라 호출 그래프에서 나옵니다.
- **에이전트 연동.** Claude Code, Codex, Cursor, Copilot, Windsurf, Kiro, Antigravity, Hermes 등과의 연결을 원할 때만 설치합니다.

## 빠른 시작

Node.js 22.12 이상과 Git이 필요합니다. CI에서 Windows와 Linux(Node 22/24)를 검증합니다.

```sh
git clone https://github.com/chan12392/grafly.git
cd grafly
npm ci
npm link

cd /path/to/your/repository
grafly build                                   # 코드·문서·PDF를 .grafly/에 색인
grafly ask "where is configuration loaded" --source
grafly callers loadConfig --depth all
```

아직 npm 레지스트리 배포판은 없고 소스에서 설치합니다.
맞는 사전 빌드 파서가 없으면 네이티브 문법 설치에 Python과 C/C++ 빌드 도구가 필요할 수 있습니다.

## 왜 Grafly인가

<p align="center">
  <img src="docs/assets/readme/how-it-works.svg" alt="Grafly 동작 방식: 로컬 그래프를 만들고 터미널 에이전트의 ask·grep·callers 질의에 답한다" width="100%">
</p>

| 하고 싶은 일 | Grafly 없이 | Grafly로 |
| --- | --- | --- |
| 어떤 처리가 어디 있는지 찾기 | grep 후 파일을 하나씩 열기 | `grafly ask "…" --source`가 `file:line`과 발췌가 붙은 심볼 순위를 반환 |
| 함수를 누가 호출하는지 알기 | 별칭 import를 놓치는 텍스트 검색 | `grafly callers fn --depth all`이 해석된 호출 그래프를 따라감 |
| 변경의 영향 검토 | diff를 읽고 추측 | `grafly blast --format markdown`이 수정한 줄에 의존하는 코드를 나열 |
| 처음 보는 저장소 파악 | 디렉터리 트리 훑기 | `grafly map`이 토큰 예산 안에서 묶음·허브·핫스팟을 보여 줌 |

이름이 같은 심볼은 질의, 경로, 작업 디렉터리로 순위를 매기고, 구분할 수 없는 경우는
추측하지 않고 모호하다고 보고합니다.

## 벤치마크

<p align="center">
  <img src="docs/assets/readme/callers-benchmark.svg" alt="별칭 import 합성 저장소에서의 callers 벤치마크" width="100%">
</p>

<p align="center">
  <img src="docs/assets/readme/token-savings.svg" alt="에이전트가 읽는 토큰: 원본 파일 대비 grafly ask" width="100%">
</p>

위 수치는 모두 기록된 측정값입니다. 측정 방법, 환경, 날짜는
[docs/assets/readme/measurements.md](docs/assets/readme/measurements.md)에 있습니다.

## 명령어

| 명령 | 하는 일 |
| --- | --- |
| `grafly build` | 코드, Markdown/텍스트, PDF 텍스트로 `.grafly/`를 만듭니다. `--deep`은 LLM 개념 지도, `--vision`은 이미지 읽기를 추가합니다. |
| `grafly ask <query>` | 정확한 `file:line`이 붙은 노드 순위. `--source`로 발췌 포함. |
| `grafly grep <pattern>` | 색인된 소스를 그래프 연결도 순으로 검색. |
| `grafly callers <symbol>` | 호출자 조회, `--direction out`이면 피호출자. `--depth all`로 전체 영향 범위. |
| `grafly blast` | diff의 영향 범위. `--format markdown`은 Mermaid 다이어그램이 담긴 PR 댓글. |
| `grafly map` | 토큰 예산 안의 저장소 개요: 묶음, 허브, 핫스팟. |
| `grafly skeleton <file>` | 파일의 시그니처만 보기. |
| `grafly check` | `.grafly/`가 코드보다 오래되면 실패(CI용). |
| `grafly serve` / `daemon` | CLI와 내장 XERJ 검색을 상주시킵니다. |
| `grafly brain` | 저장소 규칙을 로컬에 기록하고 추출. |
| `grafly run` / `output` | 명령을 한 번 실행하고, 검증된 원본 출력을 나중에 다시 조회. |

모든 명령과 옵션은 `grafly --help`로 볼 수 있습니다.

## 지원 언어

Tree-sitter 문법: TypeScript/JavaScript, Python, Go, Java, Kotlin, PHP, R, Swift.
PowerShell은 범용 추출기로 지원합니다. 네이티브 문법을 불러오지 못하면 그 사실을 알리고
WASM 추출로 대체합니다.

## 에이전트 연동

Grafly를 설치해도 에이전트 설정은 바뀌지 않습니다. 직접 선택해 연결합니다.

```sh
grafly init --dry-run    # 미리 보기
grafly init              # 감지된 에이전트 연결
grafly hooks             # 설치된 기본값과 훅 맞추기
grafly uninstall         # 연동 제거
```

다른 도구의 기존 훅은 그대로 보존됩니다. Hermes 자동 검색은
[docs/HERMES_HOOK.md](docs/HERMES_HOOK.md)를 참고하세요.

## 개인정보

- build, ask, grep, callers는 사용자 컴퓨터에서 실행됩니다.
- `--deep`, `--vision`, Brain 규칙 추출은 **사용자가 설정한** 모델을 쓰며 저장소 내용을 그 모델로 보낼 수 있습니다.
- 텔레메트리는 `GRAFLY_POSTHOG_KEY`를 직접 설정하지 않으면 꺼져 있습니다. [TELEMETRY.md](TELEMETRY.md)를 참고하세요.

## 문서

- [전체 레퍼런스](docs/REFERENCE.md) — 모든 명령, XERJ 백엔드, Brain, 훅 (영문)
- [문서 목록](docs/README.md) — 가이드와 과거 평가 기록 (영문)
- [보안](SECURITY.md) · [기여](CONTRIBUTING.md) · [이력](docs/HISTORY.md)

## 감사의 말

Grafly는 [Graft](https://github.com/trailhq/Trail-Code) 0.18.0의 그래프·질의 엔진을 바탕으로 한
독립 프로젝트이며, [XERJ](https://github.com/xerj-org/xerj)의 `xerj-fts` 라이브러리를 내장합니다.
제3자 고지는 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES/)에 있습니다.

## 라이선스

[MIT](LICENSE)
