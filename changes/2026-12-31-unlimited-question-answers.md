### Changed

- Removed character limits on Open Question answers and notes (previously 4,000 and 2,000 characters) as well as attachment count and file-size caps across protocol schemas, Host validation, message-queue capture, and the app UI.
- Open Question answers now accept any file type (not just raster images) via the file picker, paste, and drag-and-drop. Verified raster images continue to render as inline thumbnails; non-image files render as compact file chips and serve from `/api/previews/question-media/:mediaId` as sandboxed downloads (`application/octet-stream`, `Content-Disposition: attachment`, `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff`).
- To protect provider request limits and thread history, question answer delivery deterministically bounds inlined vision blocks to the previous limits (at most 12 images, 25 MB per image, and 50 MB of images in total). Additional or larger images are still accepted, saved, listed with their Host paths in the answer message, and delivered as `uploaded_file` attachments.
- Question answer and notes inputs (including the media gallery note bar) now start compact on one line and automatically expand vertically across multiple lines as entered text wraps or stacks up, scrolling internally once they reach their max height. On desktop web, `Enter` now submits even on questions marked `multiline` (previously `Enter` added a newline there); `Shift+Enter` adds a newline, and touch devices keep Return as a newline.

### Rollback notes

- Rolling back to an older Host when a persisted thread record contains more than 12 question answer files, or any answer file over 25 MB, will fail the older Host's schema validation; the older Host skips loading that thread until upgraded again.

## Maintenance review

Reviewed affected files across `@getpaseo/protocol`, `@getpaseo/server`, and `@getpaseo/app`. No unrelated legacy paths were left enforcing removed limits; `freezeQuestionAnswerImage` stays available for existing raster-only tests while production answer freezing routes through `freezeQuestionAnswerFile`, and `resolveAnswerAttachmentKinds` deterministically caps inlined vision images to 12 images / 25 MB per image / 50 MB total.
