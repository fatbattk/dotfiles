# decision-log

Records every decision you make with an agent: the question, each option offered, the option the agent explicitly recommended, what you picked and any note. One log for every project, read through per-project and per-PR views.

## Read your decisions

- **Per project:** `~/.local/share/decision-log/views/<project>.md`. Every decision, unlinked ones first, then grouped by the PR that introduced it.
- **Per PR:** `~/.local/share/decision-log/views/<project>/<host>-<owner>__<repo>-<n>.md`.
- **From an agent:** ask it to run `decision_list` (recent rounds with ids) in omp, or through the MCP server.

`<project>` is the key from the registry, else the repo's `owner/repo` with `/` written as `__` (`arcade__snake.md`). `_inbox.md` holds rounds from places with no git repo and no registry entry, such as a bb workspace; add an entry to the registry and they move on the next write.

The views are derived and safe to delete. Each write rewrites only the projects it touches (with their PR files); deleting the folder, editing the registry, or a new view layout triggers one full rebuild on the next write. The log is the only source of truth.

## Requirements

| Needs | For | Without it |
|---|---|---|
| omp, with the extension symlinked | Automatic capture of omp `ask` and bb cards, plus the agent tools | Nothing is captured automatically |
| `git` on PATH | Repo, repo path, branch and worktree on each round; resolving the project | Rounds have no repo facts and land in `_inbox`. A missing `git` is handled, not an error. No commit SHA is recorded either way |
| `bun` | Running the MCP server and `bun test` | omp still works: the extension runs inside omp's own Bun |
| bb | Nothing; bb cards are captured when omp runs inside bb | The omp TUI's `ask` is captured the same way |
| `gh` | Nothing is called. PR links come from the output of a `gh pr create` the agent runs, or from `decision_link`. Other PR CLIs count once listed under `pr_commands` in the registry, and only `github.com` links are recognised unless the registry lists more under `pr_hosts` | Link PRs with `decision_link` |

No `package.json` and no dependencies.

## Is it on?

1. **Installed:** `ls -l ~/.omp/agent/extensions/decision-log` is a symlink into this repo.
2. **Loaded:** in a fresh omp session, ask the agent to run `decision_list`. If the tool exists and answers, the running session has the extension; a symlink alone does not prove that.

omp loads it in every session; there is nothing to enable. It does nothing until a question is answered, then appends one round and rewrites the views.

## Layout

| Path | What |
|---|---|
| `src/schema.ts` | Record format v1 (the contract for other readers) |
| `src/capture.ts` | Turns question-tool payloads into rounds (pure) |
| `src/ops.ts` | Record, relate, annotate, link, list; updates the views each write can change |
| `src/views.ts` | Folds the log into decisions and renders markdown |
| `src/mcp.ts` | stdio MCP server for harnesses without a hook (Qlaw, pi) |
| `projects.example.yml` | Registry example. The real registry (repo / repo path / bb project → project key) is machine-local: `${XDG_CONFIG_HOME:-~/.config}/decision-log/projects.yml`, or `$DECISION_LOG_REGISTRY`. It stays out of this public repo because it names private repos and paths; with no registry, every repo is its own project |
| `../omp/extensions/decision-log/` | omp capture extension |

Data lives outside dotfiles, because decisions can hold internal context:

- `~/.local/share/decision-log/decisions.jsonl`: the log, append-only
- `~/.local/share/decision-log/views/`: the generated views above
- `~/.local/state/decision-log/log.lock`: write lock

`$XDG_DATA_HOME` and `$XDG_STATE_HOME` override the two roots.

## Model

- A **round** is one question as asked and answered. It never changes after it is written.
- A **decision** is a root round, plus the rounds that replaced it (`supersedes`), plus follow-up rounds hanging under any of them (`parent`). These links are only added on an explicit round id, never because two questions share a header or field name.
- A round belongs to a **project**: an explicit `project`, or the registry match for where it was made. Branch, session, thread and worktree are recorded as provenance only.
- A **PR link** is stored once it is confirmed: when this session runs `gh pr create` (or a registry `pr_commands` entry) and prints exactly one PR, or through `decision_link`. Rounds from other sessions on the same branch are only *suggested* in the PR view.
- Only choice controls are recorded (radio, checkbox, select, swipe cards). A timed-out ask is kept as `timed_out` and never settles a decision. A preselected default is stored apart from an explicit recommendation (`data-recommended` on an omp ask option, `recommended: true` on a bb card).
- A bb card's answer arrives later as a user message. It is recorded only when its question text and option labels match exactly one card asked in the same omp session; an answer to a card asked before an omp restart is not captured (record it with `decision_record`). An answer whose round is already in the log is a replay and is skipped before matching, so it never consumes a newer identical card.
- Two rationale fields are kept apart, because you may pick something other than what was recommended. `recommendationRationale` is why the agent recommended its option: captured automatically from `data-rationale="…"` on the recommended option of an omp `ask` (input, select option or swipe card), or from a `Why recommended: …` line in a bb card question's `context` when an option is marked `recommended: true` (bb drops unknown option keys before hooks see the call, so a per-option field does not survive). A reason on any other option, an option description, or context without that marker is never read as one. `decisionRationale` is why the pick was adopted, recorded only when you state it. Both can be added after capture with `decision_annotate`; later annotations win. A note on an option you did not pick is the only recorded rejection reason. These are the inputs an AEL `Decision` export would need (`rationale`, `rejected_alternatives`); a decision without a `decisionRationale` cannot be exported.
- A single-select bb card starts on its recommended option, so that option is also recorded as `preselected`.
- Capture failures warn instead of writing a wrong record: an `ask` answer whose JSON cannot be read, a bb card answer whose envelope is malformed (no `questions` list, a non-object entry, or an answer to a question it does not list), or a card answer with no single matching card that is not already in the log (a replay). At session end, cards that never saw an answer are counted in one info notice; that is not a confirmed loss (they may be unanswered), but a non-zero count after answering cards means bb's answer format changed.
- Live probes should run with `XDG_DATA_HOME`/`XDG_STATE_HOME` pointed at a scratch directory, so test rounds never enter the real log.

## Setup on a new machine

1. `install.sh` symlinks every `omp/extensions/*` folder, this one included, into `~/.omp/agent/extensions`. omp needs nothing else.
2. Copy `projects.example.yml` to `~/.config/decision-log/projects.yml` and map your monorepos and bb projects. Optional; back it up separately.
3. Other harnesses only: register the MCP server and tell the agent to call `decision_record` after each answered question. Not wired into any harness yet. Do not add it to omp, which already has the same tools from the extension. The MCP config shape:

   ```json
   {
     "mcpServers": {
       "decision-log": {
         "command": "bun",
         "args": ["/Users/<you>/src/github.com/dotfiles/decision-log/src/mcp.ts"]
       }
     }
   }
   ```

Run the tests with `bun test` in this directory.
