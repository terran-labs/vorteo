import { z } from "zod";
import { decodeFileTransfer, type FileTransferFrame } from "./file-wire.js";
export {
  FileTransferOpcode,
  encodeFileTransferFrame,
  type FileBegin,
  type FileCancel,
  type FileChunk,
  type FileEnd,
  type FileTransferFrame,
} from "./file-wire.js";

export const FileBeginMetadataSchema = z.object({
  mime: z.string().min(1),
  size: z.number().int().nonnegative(),
  encoding: z.enum(["utf-8", "binary"]),
  modifiedAt: z.string(),
  revision: z.string().optional(),
  fileName: z.string().optional(),
});

export function decodeFileTransferFrame(bytes: Uint8Array): FileTransferFrame | null {
  return decodeFileTransfer(bytes, FileBeginMetadataSchema);
}
