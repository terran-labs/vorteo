### Fixes

- A first message sent while a new thread's models are still loading waits for them, then sends once. Before, it was refused with "Model defaults are still loading". The page says that it is waiting. If the models have not loaded after 15 seconds, the text returns to the box with that reason.

## Maintenance review

Scope: App only, in a new thread's draft tab. A held message starts with the settings that apply once the models, the Host's settings and the remembered profile have loaded, and only one can be held at a time. It starts in the environment and folder selected at that moment; while a newly chosen environment is still resolving, it keeps waiting. File references and plugin attachments that cannot move to another environment are still refused, with the reason shown. Its images are kept from the attachment cleanup until it has started or its draft is restored. Closing the draft while it waits puts the text back. Known limit: reloading the page while a message waits loses it, because the saved draft is emptied on Send. Messages sent after the models load, and the New workspace page, are unchanged. One new line of text is translated into every interface language. No protocol, daemon or stored-data change. README overview and onboarding are unaffected.
