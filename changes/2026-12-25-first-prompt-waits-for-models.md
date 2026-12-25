### Fixes

- A first message sent while a new thread's models are still loading waits for them, then sends once. Before, it was refused with "Model defaults are still loading". The page says that it is waiting. If the models have not loaded after 15 seconds, the text returns to the box with that reason.

## Maintenance review

Scope: App only, in a new thread's draft tab. A held message starts with the settings that apply once the models and the remembered profile have loaded, and only one can be held at a time. Closing the draft while it waits puts the text back. Messages sent after the models load, and the New workspace page, are unchanged. One new line of text is translated into every interface language. No protocol, daemon or stored-data change. README overview and onboarding are unaffected.
