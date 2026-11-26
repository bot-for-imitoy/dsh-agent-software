# Role templates

Imported from [imitoy/AgentSoftware](https://github.com/imitoy/AgentSoftware) 
`src/main/resources/role_templates.json` (55 entries) on 2026-11-27.

Differences from upstream:

- one JSON file per template (`data/templates/<id>.json`) instead of a single keyed object;
- `role_id` → `id`, `name` → `personaName`, `interest_keywords` → `interestKeywords`,
  `system_prompt_extra` → `systemPromptExtra`;
- added `titleZh` (Chinese job title) and `defaultTools` (P1 tool tendency);
- upstream `is_default` retained as `isDefault` when present.

Regenerate with `node scripts/import-templates.mjs <role_templates.json>`.
