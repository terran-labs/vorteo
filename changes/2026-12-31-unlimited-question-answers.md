### Changed

- Removed character limits on Open Question answers and notes (previously 4,000 and 2,000 characters) as well as attachment count and file-size caps across protocol schemas, Host validation, message-queue capture, and the app UI.
- Open Question answers now accept any file type (not just raster images) via the file picker, paste, and drag-and-drop. Raster images continue to render as inline thumbnails and vision blocks; non-image files render as compact file chips, deliver to agent sessions as uploaded files, and serve from `/api/previews/question-media/:mediaId` as sandboxed downloads (`application/octet-stream`, `Content-Disposition: attachment`, `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff`).
- Question answer and notes inputs (including the media gallery note bar) now start compact on one line and automatically expand vertically across multiple lines as entered text wraps or stacks up, scrolling internally once they reach their max height.

## Maintenance review

- Reviewed affected files across `@getpaseo/protocol`, `@getpaseo/server`, and `@getpaseo/app`. No unrelated legacy paths were left enforcing removed limits; `freezeQuestionAnswerImage` stays available for existing raster-only tests while production answer freezing routes through `freezeQuestionAnswerFile`.
