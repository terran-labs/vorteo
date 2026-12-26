### Fixes

- Page Up, the mouse wheel and touch keep your place in a busy chat, even when the page is too slow to show the scroll at once. New output no longer pulls you back to the bottom.

## Maintenance review

Scope: how the web chat tells a reader's scroll from a change of layout. An upward key, wheel or touch explained a later scroll for only 100 ms. Browsers animate that scroll apart from the page, and a page drawing two to six frames a second received it 350 to 1,600 ms after the key, as late as the fourth frame, so the chat went on following and pulled the reader back. The input now counts for at least a second and ten frames. It ends sooner once it has stopped the chat from following, on a downward wheel or touch, or on a jump to the latest message. An upward scroll that ends at the bottom never counts as the reader's, because a chat that grows taller or loses content scrolls that way by itself. Web and desktop only; no wire or stored data change. The feature inventory and README overview are unaffected.
