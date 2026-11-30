# Working in this repo

Adapted from the behavioural guidelines in
[forrestchang/andrej-karpathy-skills](https://github.com/forrestchang/andrej-karpathy-skills),
keeping the two sections that catch real mistakes and dropping the one that
assumes a test suite this project does not have.

Operational knowledge — VPS paths, which shell a command belongs in, how to
typecheck each repo, how to deploy, and the traps that have cost time before —
is **not** here. It lives in `DEPLOY.md` and in the `lastfootball-ops` skill,
which are maintained. Read those before giving or running any command.

**Tradeoff:** this biases toward caution over speed. For trivial tasks, use
judgement.

## 1. Simplicity first

Minimum code that solves the problem. Nothing speculative.

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or configurability that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

The test: would a senior engineer call this overcomplicated?

## 2. Surgical changes

Touch only what you must. Clean up only your own mess.

- Don't "improve" adjacent code, comments or formatting.
- Don't refactor what isn't broken.
- Match the existing style, even where you would do it differently.
- Notice unrelated dead code? Mention it. Don't delete it.
- Do remove imports, variables and functions that *your* change orphaned.

The test: every changed line traces directly to the request.

## 3. Verify against the live system

The original guidelines say to turn every task into a failing test and make it
pass. There is no test runner in this project, so that advice would amount to
promising tests nobody runs. The equivalent here is narrower and harder:

- A clean build log is not evidence. Check the artifact contains the change.
- Check the running system, not the intent: query the database, fetch the
  public URL, read the rendered page.
- Compare what the public URL serves against what is on disk. A browser can
  hold a stale bundle long after a deploy is correct.
- Typecheck with the right command per repo — they differ, and one of them
  silently checks nothing. `lastfootball-ops` has the list.
- If a check could not be run, say so. An unverified claim is worse than an
  open question.

## 4. Before implementing

State assumptions. If several readings are possible, present them rather than
silently picking one. If a simpler approach exists, say so. If something is
unclear, stop and name what is confusing.
