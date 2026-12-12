### Fixes

- The composer counts an owner command as typed only while each edit puts one character in or takes characters out. Pasting over a selection, or a correction that swaps letters in place, now asks first.
- The question the composer asks before running a command belongs to the thread it was asked in, and declining it after the queue gesture puts the text back in the box.
- A message another agent sends with an empty identifier can no longer make the owner's command record, sharing its batch, reach the agent as quoted text.
- An owner command record redelivered after a stale provider session is still handed over as the daemon's own.
- Deleting a thread closes it to new owner commands before stopping the one that is running.
- Variation selectors and the blank braille pattern are now among the characters the confirmation writes out.

## Maintenance review

Revised the owner command entry under Projects, devices and interface for the tighter meaning of "typed". The other fixes change no documented behaviour. Still marked as source awaiting publication. README unchanged.
