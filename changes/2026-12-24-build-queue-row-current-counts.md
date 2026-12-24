### Fixes

- The Build queue row counts only computers that still answer. A computer that went away leaves the count after a minute instead of showing its last builds as running.

## Maintenance review

The app keeps a disconnected Host's last known features, so the queue query kept its last good data and the row counted it for good. `currentJobCounts` in `build-queue/count-summary.ts` leaves out an environment whose data is stale and more than a minute old; one missed read changes nothing. The thread card and the page still show old jobs with their time. The spoken Go to thread label in approvals now uses `onOneLine` too. The larger expanded Questions window from the same pull request is left out, because a wider view is delivered separately. The Build queue inventory entry is updated; README unaffected.
