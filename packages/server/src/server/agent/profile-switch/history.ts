import { z } from "zod";
import {
  AgentTimelineItemPayloadSchema,
  ProfileSwitchTimelineItemSchema,
} from "@getpaseo/protocol/messages";
import type { AgentStreamEvent, AgentProvider } from "../agent-sdk-types.js";
import type { AgentTimelineRow } from "../agent-timeline-store-types.js";

export const ProfileSwitchRecordSchema = z.object({
  switchedAt: z.string(),
  marker: ProfileSwitchTimelineItemSchema,
  /**
   * Set on a switch that carried the native session to another account, until a turn there
   * produces model output: the account may still refuse the conversation once it is used.
   * `failed` records that a turn failed first. The owner may then continue in a new session
   * with recorded context; nothing changes without that choice.
   */
  unconfirmedCarry: z.object({ failed: z.boolean().optional() }).optional(),
});
export type ProfileSwitchRecord = z.infer<typeof ProfileSwitchRecordSchema>;

/** Only a thread's latest switch can wait for confirmation: a later switch replaces its session. */
export function withoutUnconfirmedCarry(record: ProfileSwitchRecord): ProfileSwitchRecord {
  if (!record.unconfirmedCarry) return record;
  const { unconfirmedCarry: _confirmed, ...rest } = record;
  return rest;
}

export const SwitchHistoryEventSchema = z.object({
  timestamp: z.string(),
  turnId: z.string().optional(),
  item: AgentTimelineItemPayloadSchema,
});
export type SwitchHistoryEvent = z.infer<typeof SwitchHistoryEventSchema>;

/**
 * Provider history covers only the current native session, which lives in the current
 * account's home. Everything the thread showed before its latest switch, ending with that
 * switch's marker, is retained and replayed first. A switch that carried the native session
 * retains nothing: the session still holds that history, and the next retaining switch stores
 * the rows since the previous retaining one. Each switch retains only the rows after
 * the previous switch's marker; earlier rows already live in that switch's segment.
 */
export function* selectSwitchSegmentEvents(
  rows: readonly AgentTimelineRow[],
  previousSwitchId: string | null,
  record: ProfileSwitchRecord,
): Generator<SwitchHistoryEvent> {
  let start = 0;
  if (previousSwitchId !== null) {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const item = rows[index].item;
      if (item.type === "profile_switch" && item.switchId === previousSwitchId) {
        start = index + 1;
        break;
      }
    }
  }
  for (let index = start; index < rows.length; index += 1) {
    const row = rows[index];
    yield {
      timestamp: row.timestamp,
      ...(row.turnId ? { turnId: row.turnId } : {}),
      item: row.item,
    };
  }
  yield { timestamp: record.switchedAt, item: record.marker };
}

/**
 * Splits a thread's switches at its current native session. `carried` is the trailing run of
 * switches that carried that session: it holds their history itself, so they retain no segment.
 * `retained` is the switch before them, whose segment chain holds everything older.
 */
export function splitCarriedSwitches(records: readonly ProfileSwitchRecord[] | undefined): {
  retained: ProfileSwitchRecord | undefined;
  carried: ProfileSwitchRecord[];
} {
  const all = records ?? [];
  let start = all.length;
  while (start > 0 && all[start - 1].marker.nativeSession) start -= 1;
  return { retained: all[start - 1], carried: all.slice(start) };
}

/**
 * A carried native session replays its whole history but not the markers of the switches that
 * carried it. Places each marker before the first provider event recorded after its switch, or
 * at the end. Time only positions markers: no provider event is dropped or repeated.
 */
export async function* insertCarriedSwitchMarkers(
  history: AsyncIterable<AgentStreamEvent> | Iterable<AgentStreamEvent>,
  provider: AgentProvider,
  carried: readonly ProfileSwitchRecord[],
): AsyncGenerator<AgentStreamEvent> {
  let next = 0;
  const marker = (record: ProfileSwitchRecord): AgentStreamEvent => ({
    type: "timeline",
    provider,
    timestamp: record.switchedAt,
    item: record.marker,
  });
  for await (const event of history) {
    if (event.type === "timeline" && event.timestamp) {
      const at = Date.parse(event.timestamp);
      while (next < carried.length && at > Date.parse(carried[next].switchedAt)) {
        yield marker(carried[next]);
        next += 1;
      }
    }
    yield event;
  }
  for (; next < carried.length; next += 1) yield marker(carried[next]);
}

export async function* prependSwitchHistory(
  retained: AsyncIterable<SwitchHistoryEvent> | Iterable<SwitchHistoryEvent> | null,
  provider: AgentProvider,
  history: AsyncIterable<AgentStreamEvent> | Iterable<AgentStreamEvent>,
): AsyncGenerator<AgentStreamEvent> {
  for await (const event of retained ?? []) {
    yield {
      type: "timeline",
      provider,
      timestamp: event.timestamp,
      ...(event.turnId ? { turnId: event.turnId } : {}),
      item: event.item,
    };
  }
  yield* history;
}
