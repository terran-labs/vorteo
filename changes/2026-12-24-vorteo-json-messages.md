### Features

- Project settings messages name the settings file a project really uses, `vorteo.json` or `paseo.json`.

## Maintenance review

The app reads the optional `configFileName` the Host sends and shows it in the commit, reload and save messages; without it the file is `paseo.json`, the only one an older Host knows. A failed read names both files, because the Host does not say which one failed. The `vorteo.json` settings file entry in the customizations inventory gains one sentence. README overview and onboarding are unchanged.
