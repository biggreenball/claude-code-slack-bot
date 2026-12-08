# Capabilities we built ourselves

Input for the "replace what we built" lane of the daily OSS scan (`src/oss-scan.ts`).
Each `-` line is one hand-rolled capability. The `→` part is the GitHub search query.

**Keep queries to 2–3 words.** GitHub's repo search ANDs terms against name/description/
readme; four or more words reliably returns zero results.

Add a line when we build something ourselves that a library plausibly already does.
Delete a line when we adopt a library for it (then it isn't ours to replace anymore).

- Carrier tracking-number validation and check digits (`lib/tracking/validate-tracking.ts`) → `tracking number`
- Carrier tracking URL construction (`lib/tracking/carrier-urls.ts`) → `carrier tracking`
- PDF → text extraction (`lib/parse-pdf.ts`) → `pdf extract`
- LLM JSON extraction and repair (`lib/ai/json-extract.ts`) → `llm json`
- Invoice / AP line-item extraction (`lib/ap/extract.ts`) → `invoice extraction`
- Email .eml parsing and attachment handling (`lib/slack/parse-eml.ts`) → `eml parser`
- Slack message normalization (`lib/channels/slack-normalizer.ts`) → `slack normalize`
- Slack Block Kit construction (`lib/slack/`) → `block kit`
- Unit / machine name normalization (`normalizeUnit`, `normMachine`) → `fuzzy match`
- Request rate limiting (`lib/rate-limit.ts`) → `rate limit`
- CardDAV contact server (`lib/carddav/`) → `carddav server`
- Agent tool-loop orchestration (`lib/agents/`, `interpret.ts`) → `agent loop`
- MCP server implementation (`lib/mcp/`) → `mcp server`
- Structured-output schema enforcement over LLM calls (`runAiJson`) → `structured output`
