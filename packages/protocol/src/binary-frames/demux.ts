import { HOST_ROUTE_OPCODE, decodeHostRouteFrame, type HostRouteFrame } from "./host-route.js";
import {
  decodeFileTransferFrame,
  FileTransferOpcode,
  type FileTransferFrame,
} from "./file-transfer.js";
import { decodePluginFrame, PluginFrameOpcode, type PluginFrame } from "./plugin.js";
import {
  decodeTerminalStreamFrame,
  TerminalStreamOpcode,
  type TerminalStreamFrame,
} from "./terminal.js";

export type BinaryFrame =
  | { kind: "host_route"; frame: HostRouteFrame }
  | { kind: "terminal"; frame: TerminalStreamFrame }
  | { kind: "file_transfer"; frame: FileTransferFrame }
  | { kind: "plugin"; frame: PluginFrame };

const TERMINAL_OPCODES = new Set<number>(Object.values(TerminalStreamOpcode));
const FILE_TRANSFER_OPCODES = new Set<number>(Object.values(FileTransferOpcode));
const PLUGIN_OPCODES = new Set<number>(Object.values(PluginFrameOpcode));

export function decodeBinaryFrame(bytes: Uint8Array): BinaryFrame | null {
  const opcode = bytes[0];
  if (opcode === undefined) {
    return null;
  }
  if (opcode === HOST_ROUTE_OPCODE) {
    const frame = decodeHostRouteFrame(bytes);
    return frame ? { kind: "host_route", frame } : null;
  }
  if (TERMINAL_OPCODES.has(opcode)) {
    const frame = decodeTerminalStreamFrame(bytes);
    return frame ? { kind: "terminal", frame } : null;
  }
  if (FILE_TRANSFER_OPCODES.has(opcode)) {
    const frame = decodeFileTransferFrame(bytes);
    return frame ? { kind: "file_transfer", frame } : null;
  }
  if (PLUGIN_OPCODES.has(opcode)) {
    const frame = decodePluginFrame(bytes);
    return frame ? { kind: "plugin", frame } : null;
  }
  return null;
}
