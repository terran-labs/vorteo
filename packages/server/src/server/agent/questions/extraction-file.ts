import { readFile } from "node:fs/promises";
import path from "node:path";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writePrivateFileAtomicSync } from "../../private-files.js";

/**
 * COMPAT(questionExtraction): the choice lives beside config.json, never inside it: a daemon from
 * before the setting validates config.json strictly and would refuse to start with an unknown
 * key. It never reads this file, so a rollback needs no preparation. (The same pattern as
 * usage-rollover.json, usage-rollover-file.ts.)
 */
export const QUESTION_EXTRACTION_FILE = "question-extraction.json";

const QuestionExtractionSchema = z.object({ enabled: z.boolean() });
type QuestionExtraction = NonNullable<MutableDaemonConfig["questionExtraction"]>;

/**
 * The stored choice. Off when there is none or it cannot be read: the check calls a model, so the
 * owner switches it on.
 */
export async function readQuestionExtractionFile(
  paseoHome: string,
  warn: (message: string) => void,
): Promise<QuestionExtraction> {
  const file = path.join(paseoHome, QUESTION_EXTRACTION_FILE);
  try {
    return QuestionExtractionSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    if (!missing) warn(`${file} could not be read. Questions typed in a reply are not looked for.`);
    return { enabled: false };
  }
}

/** Written synchronously inside the config store's write, before the live config changes. */
export function writeQuestionExtractionFile(paseoHome: string, choice: QuestionExtraction): void {
  writePrivateFileAtomicSync(
    path.join(paseoHome, QUESTION_EXTRACTION_FILE),
    `${JSON.stringify({ enabled: choice.enabled }, null, 2)}\n`,
  );
}
