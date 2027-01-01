### Changed

- Long runs of blank lines in an agent reply no longer freeze the Host while it prepares a notification or checks for a question.

## Maintenance review

Notifications compact whitespace in long replies and permission requests before formatting the first 4,000 characters for a 220-character preview. The question scan still checks the end of the reply. Both scans keep indentation on one line, and the question scan avoids repeatedly matching incomplete links. Saved conversations and message formats are unchanged.
