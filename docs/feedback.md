# Feedback

Players can tell the developer about a bug or an idea without leaving the game. Every message is kept on the server, and a
server set up for it also opens each one as a GitHub issue.

## For the player

- In the game: the **feedback** chip in the top bar (under "more" on a narrow window).
- On the home page: **Feedback** in the footer.

The box asks what it is (a suggestion, something broken, anything else) and for up to 2,000 characters. Before anything is sent
it says where the message goes: to the developer, and, on a server that opens issues, to a public GitHub issue with the mayor's
name on it. With the message go the build, the kind of world, the game day, the map position, the mayor's rank and residents,
the window size and the browser's language; nothing else. A draft survives closing the box until the tab is closed.

The offline build on a static host has no server to take a message, so the box says so and links to the issue tracker.

## For whoever runs the server

Feedback is on by default and needs no setup: messages are appended to `feedback.jsonl` beside the world file (in the image,
`/data/feedback.jsonl`, on the volume), one JSON object a line.

| Variable | |
|---|---|
| `FEEDBACK=0` | no feedback: the chip's box says this copy cannot send |
| `FEEDBACK_FILE` | where messages are kept (default: `feedback.jsonl` beside `WORLD_FILE`) |
| `FEEDBACK_GITHUB_REPO` | `owner/name`: open each message as an issue there |
| `FEEDBACK_GITHUB_TOKEN` | a token that may open issues on that repository; a fine-grained token with **Issues: read and write** on that one repository is enough |
| `TRUST_PROXY=1` | the server is behind one proxy that sets `X-Forwarded-For`: limit by the address it gives, not the proxy's |

Both GitHub variables must be set, or messages stay in the file only. An issue is titled by kind and the message's first
line, labelled `feedback` plus `bug`, `enhancement` or `question`, and carries the message quoted with a small table of where
the player was. Every `@` in it is made inert, so a stranger's message notifies nobody, and HTML is escaped. The browser's
user agent is kept in the file and not put in the issue. The sender's address is used for the rate limit and never stored.

On a public repository the issues are public. The box tells the player so; do not point it at a public repository if you
would rather read feedback privately. A private repository works the same way.

### Limits

The endpoint is open to anyone who can load the page, so:

- a body over 8 KB is refused; text is cut at 2,000 characters; under 5 is refused
- one address: 5 messages in 10 minutes
- the whole server: 300 messages a day kept, 40 issues a day opened (the rest wait in the file)
- a feedback file over 5 MB takes no more until it is moved away

### Reading it, and sending what waited

```
npm run feedback                 every message, oldest first
npm run feedback -- waiting      those with no issue yet
npm run feedback -- send --dry   what "send" would open
npm run feedback -- send         open an issue for each (needs the two GitHub variables)
```

`send` is how messages taken while GitHub was down, over the day's cap, or before the token was set become issues. With the
GitHub CLI signed in: `FEEDBACK_GITHUB_REPO=owner/name FEEDBACK_GITHUB_TOKEN=$(gh auth token) npm run feedback -- send`.
In a container: `docker compose exec civitas npm run feedback`.

## The API

`POST /api/feedback` with `{ kind: 'bug' | 'idea' | 'other', text, name?, context? }` answers `{ ok: true, id, issue? }`, or
`{ error }` with 400, 413, 429 or 507. `GET /api/config` has `feedback: {}` when the server takes feedback, and
`feedback: { issues: <tracker url> }` when messages become issues.

## Checking

`npm run feedback:check` runs the endpoint over HTTP with GitHub stood in for: what is kept, what is refused, the limits, and
what an issue contains.
