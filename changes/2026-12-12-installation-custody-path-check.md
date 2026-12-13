### Maintenance

- Reduce repeated filesystem lookups when verifying retained installation files and their ancestors.

## Maintenance review

The custody check now combines lexical normalization with its existing ancestor identity walk. The regression exercises noncanonical paths, file and ancestor links, and an ancestor replaced after capture. The existing inventory still describes the custody boundary accurately. README overview and onboarding remain accurate.
