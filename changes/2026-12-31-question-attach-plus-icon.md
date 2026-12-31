### Changed

- Replaced the paperclip icon on the Open Question answer attachment button with the standard `+` icon to match the primary message composer.

## Maintenance review

Updated `AttachPhotoButton` in `packages/app/src/open-questions/answer-controls.tsx` from `Paperclip` to `Plus` (`lucide-react-native`); no other Open Question attach controls rendered a paperclip icon.
