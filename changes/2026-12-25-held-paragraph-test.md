### Maintenance

- Browser tests: the test that holds a paragraph still while a response streams no longer fails when a slow machine delivers its wheel turn late.

## Maintenance review

Scope: one browser test, no product change. The test that holds a paragraph still while a response streams turned the wheel, waited 150 ms and placed its paragraph. On a throttled machine the wheel's scroll landed after that and moved the paragraph, which read as a fault in the chat. It now waits until the chat shows that the reader has left the bottom. The feature inventory and README overview are unaffected.
