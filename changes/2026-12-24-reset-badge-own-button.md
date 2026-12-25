### Fixes

- In the profile and model pickers, the usage reset badge is a button of its own on the row's last line. Tapping it no longer chooses the profile, and it no longer squeezes the row's text.

## Maintenance review

App only. A picker row with an action keeps its own button behind the text, because a button cannot hold another, and speaks the whole row to screen readers. On touch screens the badge's larger tap area grows down to the row's edge, never over the line above. An independent reader found it ready after one touch fix. It has not been tried on a phone. README overview and onboarding are unchanged.
