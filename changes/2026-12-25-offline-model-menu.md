### Fixes

- Opening the model menu while a computer is disconnected says to reconnect again, in every language, instead of showing only "Model" beside a greyed-out Send button.

## Maintenance review

Scope: the combined model menu in the composer. The older chooser explained why nothing could be picked while its Host was offline; the combined menu that replaced it did not. It now shows the same sentence above its choices, which stay disabled until the connection returns. The list of computers still works, so a thread can move to one that is connected. The sentence was fixed English in the older chooser and is now translated for both. The offline draft browser test checks the menu, and holds back the provider list so a default profile cannot fill the draft before the connection drops. No wire or stored data change. The feature inventory and README overview are unaffected.
