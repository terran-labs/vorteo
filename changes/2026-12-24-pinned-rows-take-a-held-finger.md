### Fixes

- Holding a finger on the name of a pinned folder or workspace opens its menu too, not only beside the buttons.

## Maintenance review

The pinned line gave its row a long press handler on the web as well, where it did nothing. The press library then keeps the browser's right click for a held finger from the row. The handler is now set only in the phone and tablet apps. The browser case for a held finger starts with a touch, as a phone does. The folder menu order entry of the inventory already describes the behavior. README overview and onboarding are unchanged.
