### Internal

- The test for a row's project icon in the status view draws the row with the app settings it reads.

## Maintenance review

One browser test only: it draws its row through `mountRows`, which gives the query client that `root-app.tsx` provides in the app. Its session also has the empty lists of projects and Spaces a real one starts with. No app code changes. README unaffected.
