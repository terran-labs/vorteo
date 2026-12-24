### Improvements

- When the page does have to fetch the whole thread list, it asks for 100 threads at a time instead of 15, so a long list arrives in far fewer round trips.

## Maintenance review

`AGENT_PAGE_LIMIT` in `runtime/directory-sync/index.ts` goes from 15 to 100. Pages stay bounded, which is what keeps one frame from holding up heartbeats on a slow link: 100 threads are 330 to 470 KB before the connection's compression, less than many single conversations. With 634 active threads, a full fetch took 7 requests and 230 ms on the Host's own machine instead of 43 requests and 845 ms; each request saved also saves a network round trip. README overview and onboarding are unchanged.
