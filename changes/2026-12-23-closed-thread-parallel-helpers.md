### Improvements

- A closed Claude thread whose workflow ran several helpers at once opens faster too.

## Maintenance review

A workflow run's records are read in time order, so helpers that worked at the same time alternate between their files. The transcript reader kept one block for all files and read it again at every switch; it now keeps one per file. A pass holds at most 16 MB of blocks, or one larger record: many files get smaller blocks, and the block read longest ago goes first. Reading 8 helpers of 700 records takes 28 ms instead of 390 ms before the block reads, and 400 helpers of 60 records 182 ms instead of 1110 ms. The reader's block is typed as a plain `Buffer`, which the server build needs. README overview and onboarding are unchanged.
