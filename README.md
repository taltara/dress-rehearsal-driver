# dress-rehearsal-driver

A browser that simulated users can drive. Each persona (an AI agent playing a real person) gets its own isolated
browser and works it with one shell command per action. It's the companion to the
[dress-rehearsal](https://github.com/taltara/dress-rehearsal) agent skill, which casts the personas, writes their
briefs and turns their reports into findings. It also works on its own with any agent that can run a shell command.

What it does for a run:

- **Many personas at once, fully isolated.** One background Chromium, one separate browser context per persona:
  cookies, storage and tabs never leak between them.
- **Short answers.** After each action you get what changed on screen since the last one, not the whole page.
- **Nothing missed.** Toasts, alerts, live regions, dialogs, console errors and failed requests are caught as they
  happen and reported with the next result, even if they were gone a moment later.
- **Batches.** Several actions in one call, in order, stopping at the first error.
- **A record and a replay.** Every action is logged; the runner replays a persona up to any step to reproduce a
  finding.

## Install

Needs Node 20 or later.

```sh
git clone https://github.com/taltara/dress-rehearsal-driver
cd dress-rehearsal-driver
npm install
npx playwright install chromium   # skip if Playwright 1.63's Chromium is already installed
```

Run it as `node /path/to/dress-rehearsal-driver/bin/drd.mjs …` (or put `bin/` on your `PATH` and call `drd`).

## Commands

```sh
drd start --persona P1 [--viewport 375x812] [--mobile] [--scale 3] [--tab main] [--out ./drd-out]
drd P1 '<action>'                 # one action
drd P1 '[<action>, <action>, …]'  # a batch: in order, stops at the first error
drd stop [--persona P1]           # close one persona, or the whole server
drd replay --persona P1 [--until 12] [--as P1-replay] [--out ./drd-out]
```

- `start` starts the background server if it isn't running (or reuses it), opens a fresh context for the persona and
  prints `ready`. Defaults: 1280x800, not mobile. `--mobile` turns on touch (taps) and phone-style viewport handling; scale defaults to
  3 on mobile, 1 otherwise. `--tab` names the first tab (default `main`). Starting a persona again rotates its old
  log aside.
- `replay` opens a fresh context (named `P1-replay` unless you pass `--as`), runs P1's logged actions up to step
  `--until` (looks and screenshots are skipped), and leaves it open: drive it with `drd P1-replay '…'`. It lists each
  step as `same` or how it differed (now fails, different page). Pass the same `--out` you gave `start`.
- Add `--json` to any command for raw JSON instead of text.
- The server shuts itself down after 30 minutes without requests.

## Actions

Every action is a JSON object with `cmd`:

| Action | Fields |
|---|---|
| `{"cmd":"goto","url":"…"}` | open a page |
| `{"cmd":"look"}` | the whole page again |
| `{"cmd":"click","role":"button","name":"Save"}` | click (a tap on mobile). Target by `role` + `name`, or `label`, or `text`; add `"exact":true` for an exact name and `"nth":0` when several match |
| `{"cmd":"fill","label":"Email","value":"…"}` | replace a field's content (same targets as click) |
| `{"cmd":"select","label":"Country","value":"France"}` | pick from a dropdown |
| `{"cmd":"type","text":"…"}` | type into whatever has focus |
| `{"cmd":"press","key":"Tab"}` | a key: Enter, Escape, Shift+Tab, Backspace… |
| `{"cmd":"hold","role":"button","name":"Delete","ms":2000}` | press and hold (for hold-to-confirm), up to 10 s |
| `{"cmd":"scroll","dy":600}` | scroll down (negative for up) |
| `{"cmd":"reload"}`, `{"cmd":"back"}`, `{"cmd":"forward"}` | as in a browser |
| `{"cmd":"wait","ms":3000}` | wait, up to 15 s |
| `{"cmd":"switch","to":"console","url":"…"}` | go to a named tab; the first switch to a new name opens it (at `url` if given). Other tabs keep their state |
| `{"cmd":"shot","name":"F1-code","full":true}` | screenshot to `<out>/<persona>/F1-code.png`; `full` = the whole page, not just the screen |
| `{"cmd":"report","data":{…}}` | save the persona's final report as `<out>/<persona>/report.json` |
| `{"cmd":"quit"}` | close this persona |

Any action can also take `"full":true` (except `shot`, where it means full page) to get the whole page back instead
of the changes, and `"dialog":"accept"` to accept a confirm or prompt it triggers. Otherwise confirms and prompts
are dismissed, alerts accepted, and either way reported.

Two more fields record what the persona thinks, for the log and for anyone watching: `"expect":"My games refresh"` on an
important press says what they think will happen (it comes back as `you expected:`, next to what did), and
`"surprise":"It only said linked"` on their next action says how it turned out differently. Neither changes the action.

## What comes back

```
#4 click ok · 212ms
url: http://localhost:8097/settings
focused: button "Save"
messages:
  status: Saved
  network: POST /api/profile → 500
changed:
  + heading "Profile saved" [level=2]
  ~ textbox "Email": ana@example.test  (was: textbox "Email")
  - button "Save"
```

- `#4` is the step number in the action log; cite it in findings so the runner can replay to it.
- `url`, and `focused`: the role and name of what has keyboard focus, or `nothing`.
- `messages`: everything brief since the last result: toasts and live regions (`status:` / `alert:`), dialogs,
  `console error:`, `page error:`, and `network:` for failed requests (method and path only: no query strings,
  bodies or headers). Repeats are counted (`×3`). Messages from another tab are tagged with its name.
- `changed`: lines of the page's accessibility tree that were added (`+`), removed (`-`) or changed (`~`) since the
  last result on this tab. When most of the page changed (a new page), you get `page:` with the whole tree instead
  (cut at 8,000 characters). `look` always returns the whole page.
- With more than one tab open: `tab` and the list of tabs.
- Errors are one line, then the same state: `#5 click ERROR: No element matches {"role":"button","name":"Sav"}. On
  the page: button "Save changes" | …`. A batch that stops says how many actions weren't run.

## In a persona brief

Paste this into the shared part of the briefs (fill in the path and the persona's name):

> You have a private browser for this test. Drive it only with this command (nothing else in the shell: a real user
> only sees the page): `node <path>/bin/drd.mjs P1 '<json>'`. Start with `{"cmd":"look"}`. Each answer shows what
> changed on screen since your last command, any brief messages that appeared (toasts, alerts, errors), the URL and
> what has focus; `{"cmd":"look"}` shows the whole page. Act by what you see: `{"cmd":"click","role":"button","name":"Save"}`
> (or `"label"` / `"text"`, plus `"nth":0` if several match), `fill` (with `"value"`), `select`, `type`, `press`,
> `hold` (with `"ms"`), `scroll` (`"dy"`), `reload`, `back`, `wait` (`"ms"`), `switch` (`"to"` a tab name),
> `shot` (`"name"`, for evidence). Send several in one call as a JSON list when you already know the next steps.
> Before a press that matters, add `"expect"`: what you think will happen. If something else happens, say so with
> `"surprise"` on your next action. Note the step number (`#12`) of anything you report.

The runner starts each persona (`drd start --persona P1 …`) before launching it, and resets nothing else: each
`start` is a fresh, empty browser profile.

Briefs that move between two named tabs without a URL (`{"cmd":"switch","to":"console"}`, then back to
`"playbooq"`) work if the runner names the first tab and opens the second once before launching the persona:
`drd start --persona P1 --tab playbooq …`, then
`drd P1 '[{"cmd":"switch","to":"console","url":"…"},{"cmd":"switch","to":"playbooq"}]'`.

## Files

`<out>/<persona>/actions.jsonl` has one line per action: step, time, tab, the action, how long it took, whether it
worked, the URL and the messages. It holds what personas typed (test data only) and the URLs they visited, so keep it
with the run, not in a public place. `session.json` keeps the start options for replay; screenshots sit next to them.
`live.png` is a small picture of the persona's screen, replaced after each action, so a viewer can follow the run.

## Security

The server listens on 127.0.0.1 only, on a random port. The port and a random token live in a state file in a
private folder under your temp directory (`drd-<uid>`, mode 700); every request needs the token. Page text is only
ever returned as data, never run. Each persona starts from an empty browser profile; the driver never reads your
own browser's cookies or storage. Set `DRD_STATE_DIR` to use another state folder (the tests do).

## Tests

```sh
npm test
```

They start the real server against a small page served by the tests: isolation between personas, diffs, a 200 ms
toast, dialogs and failed requests, hold-to-confirm, tabs, batches, the log and replay, and the token check.

## License

MIT, by Tal Tarablus.
