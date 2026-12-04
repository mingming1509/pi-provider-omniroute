# pi-omniroute-provider

Registers [OmniRoute](https://github.com/diegosouzapw/OmniRoute) as a model
provider in the Pi coding agent. The default targets a
standard local OmniRoute install at `http://localhost:20128/v1`; `/login
omniroute` can point it at any local or hosted endpoint.

OmniRoute puts many upstream providers behind one OpenAI-compatible gateway.
At startup the extension calls `GET /v1/models` and registers the chat models
it finds, with each model's context window, output limit, vision, reasoning
effort tiers and pricing. Embedding, image, audio, rerank and other non-chat
rows are skipped. Requests use Pi's built-in `openai-completions` API.

Server profiles ("aliases") work the same way as in the 9Router plugin. Each
named profile is a separate provider (`omniroute-<alias>`) with its own
endpoint, key and model list.

## Install

Requires Pi (`pi` in `PATH`) and a running OmniRoute server.

```bash
pi install /absolute/path/to/pi-omniroute-plugin
pi list
```

A local-path install loads this directory in place. After you edit or update
it, restart Pi or run `/reload`. To install for one project only, run
`pi install -l /absolute/path/to/pi-omniroute-plugin` inside that project.

Try it once without installing:

```bash
pi --no-extensions -e /absolute/path/to/pi-omniroute-plugin/index.ts --list-models omniroute
```

`--no-extensions` avoids loading a second, installed copy. Don't load an
installed copy and `-e` together in normal use.

## Log in

Run `/login omniroute`, or choose OmniRoute from the `/login` list.

1. Enter the endpoint. Leave it empty to keep the current one. A bare origin
   such as `http://localhost:20128` becomes `http://localhost:20128/v1`.
2. Paste an API key from the OmniRoute dashboard (**API Keys**).

The key is checked against `/v1/models` before Pi saves it, and the models
are registered right away. You don't need `/reload`. Then pick a model:

```text
/model omniroute/<model-id>      e.g. /model omniroute/auto
```

Headless:

```bash
pi --model omniroute/auto --print "hello"
```

Instead of `/login` you can export `OMNIROUTE_API_KEY=sk-...`. A key saved by
`/login` takes precedence over the environment variable.

## Profiles (aliases)

Use `/omniroute` to manage server profiles. It opens a menu, or you can pass
the action directly:

```text
/omniroute list              # all profiles, endpoints and model counts
/omniroute add work          # add alias "work" (prompts for its /v1 URL)
/omniroute update work       # change an endpoint and re-probe it
/omniroute check work        # re-discover models and report connectivity
/omniroute remove work
```

`default` is reserved for the `omniroute` provider. After you add an alias,
run `/login omniroute-work` to store its key, then select
`/model omniroute-work/<model-id>`. Alias names use lowercase letters, digits
and hyphens, start with a letter, and are at most 32 characters.

Endpoints are stored in `~/.pi/agent/omniroute.json` (file mode 0600; a
different directory if `PI_CODING_AGENT_DIR` is set). Keys never go there.
They stay in Pi's auth store (`auth.json`).

- Removing a profile unregisters it immediately but **does not delete its
  saved key**. Run `/logout omniroute-<alias>` to clear the key.
- Re-adding an alias with the same name reuses its saved key.
- Changing an endpoint keeps the old key. Run `/login` again if the new
  server needs a different one.
- `OMNIROUTE_BASE_URL` and `OMNIROUTE_API_KEY` apply only to the default
  profile.

## Configuration

| Env var              | Default                     | Effect                                         |
| -------------------- | --------------------------- | ---------------------------------------------- |
| `OMNIROUTE_BASE_URL` | `http://localhost:20128/v1` | Endpoint of the default profile                |
| `OMNIROUTE_API_KEY`  | unset                       | Key for the default profile when none is saved |

For the default profile's endpoint, precedence is: `OMNIROUTE_BASE_URL`, then
`omniroute.json` (written by `/login` and `/omniroute update`), then the
built-in default. While `OMNIROUTE_BASE_URL` is set, `/login` and
`/omniroute update` refuse to switch the default profile to a different URL.

## How models are mapped

| OmniRoute `/v1/models` field                                        | Pi model field                     |
| ------------------------------------------------------------------- | ---------------------------------- |
| `name` (falls back to `id`)                                         | `name`                             |
| `context_length`, else `max_input_tokens`, else 128000              | `contextWindow`                    |
| `max_output_tokens`, else min(16384, context), capped at 131072     | `maxTokens`                        |
| `capabilities.vision` or `"image"` in `input_modalities`            | `input: ["text", "image"]`         |
| `capabilities.reasoning` or `capabilities.thinking`                 | `reasoning`                        |
| `capabilities.effort_tiers`                                         | `thinkingLevelMap` (see below)     |
| `pricing.input` / `output` / `cached` / `cache_creation` (USD/1M)   | `cost` (0 when OmniRoute omits it) |
| `type` other than `chat`                                            | skipped                            |

**Thinking levels.** When a reasoning model declares effort tiers that match
Pi's thinking levels, Pi offers exactly those levels and sends the chosen one
as `reasoning_effort`. Pi's `xhigh` and `max` are offered only when OmniRoute
lists them. A model without matching tiers keeps Pi's defaults.

## Troubleshooting

**A model fails with 400 "exceeds the model's maximum context length".**
Output limits are already capped at 131072 tokens. If the advertised
**context window** is larger than the upstream's real limit, override it for
that model in `~/.pi/agent/models.json`. Pi ignores unknown ids, so use the
exact id that `/model omniroute/` shows:

```json
{
  "modelOverrides": {
    "omniroute/glm/glm-5.3": { "contextWindow": 400000 }
  }
}
```

**No OmniRoute models appear.** Discovery needs a reachable `/v1/models`
and a valid key. If the server was down or the key was missing at startup,
the provider stays registered with no models so that `/login` still works.
Run `/omniroute check` or open `/model`, which refreshes the list, once the
server is reachable.

**OmniRoute runs without `REQUIRE_API_KEY`.** Pi still needs a credential
before it uses a provider. Create a key in the dashboard and log in with it.
