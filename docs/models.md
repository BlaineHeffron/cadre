# Models

`modules/sessions/models.mjs` is the only list of model ids, labels, efforts and defaults. The server, the MCP schemas and
the UI (through `GET /api/agent-bus/model-catalog` and `GET /api/agent-provider-preferences`) all read it.

## Adding or changing a model

- **Add a model:** add one line to the provider's `models`, e.g. `{ id: 'gpt-7-sol', label: 'GPT-7 Sol' }`. Set `efforts` or
  `defaultEffort` only where they differ from the provider's `efforts` or from `medium`.
- **Retire a model:** replace its line with `{ id: '…', removed: true }`, so discovery cannot bring it back.
- **Change a shipped default:** edit the provider's `defaultModel` (`graderModel` for session grading).
- **Change a default on a running instance:** Settings → Default Models, or
  `PUT /api/agent-provider-preferences` with `{"defaultModels": {"codex": "<id>"}}` (`null` returns to the catalog
  default). It applies from the next launch, without a restart or deploy. The model must be in the catalog or offered by the provider now (see [Runtime discovery](#runtime-discovery)).

Precedence for a launch: the model it names, then the job's saved or env model, then the prompt profile's `defaultModels`
entry for the provider, then the Settings default, then the catalog default. A job with no model of its own stores none and
gets the default at launch. A scheduled task already registered with a model keeps it; for the daily session improver,
switching it off and on clears a model the config no longer pins.

## Runtime discovery

What a provider reports locally is merged in when available, and the catalog is used otherwise: efforts from the Codex CLI's
`models_cache.json`, ids from `agy models` and `pi --list-models`, and ids from the OpenAI and Anthropic APIs when a key is set.
