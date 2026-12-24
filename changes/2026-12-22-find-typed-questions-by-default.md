### Improvements

- Questions an agent types in its reply, without using the question tool, can reach Open questions once the check is switched on. Until now nothing could store that choice, so it never ran.

## Maintenance review

`questionExtraction` is absent in every daemon config, because the stored config refuses the key and the settings patch drops it. The check in `createProseQuestionExtractor` therefore treats an absent value as on. It reads the live config itself, so `bootstrap.ts` no longer decides. `enabled: false` still stops it before any model call. The rest of the check is unchanged: at most one tool-less model call per turn on a Claude or Codex account, and none for a held import. The new case in `prose-extractor.test.ts` fails when an absent value means off. The compatibility note and the inventory entry no longer advise writing the key to `config.json`, which stops the daemon from starting. Nothing new is written to disk. README unchanged.
