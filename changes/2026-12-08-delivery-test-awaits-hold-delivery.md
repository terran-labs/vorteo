### Maintenance

- The message queue's edit-hold test waits for the delivery its hold timer started before it removes the queue's folder, so a slow machine no longer ends the run with an unhandled delivery conflict.

## Maintenance review

Test only. The test ended as soon as the last message's provider start was called and then deleted the store while that timer-started delivery was still recording its result; the store then reported the attempt as no longer current and the test's port rethrew it with nobody listening. Reproduced by slowing the store's settle step; the daemon's own port only logs such failures, so the installed code has no unhandled path here. No feature, inventory or README change.
