import { z } from "zod";
import { ProviderOverrideSchema } from "./provider-config.js";
import { JsonValueSchema } from "./provider-login.js";

/**
 * Portable provider policy. Runtime arguments, account homes and credentials stay local.
 * COMPAT(primaryConnectionAutomatic): added 2026-11-25. Older strict readers reject
 * `automaticPrimary`, so coordinators send it only to owner clients that ask with the
 * X-Vorteo-Automatic-Primary header, admission readers that ask with `automaticPrimary=1`, and
 * daemons that report `installationPrimaryConnectionAutomatic`.
 * COMPAT(accountOrderFloor): added 2026-12-24. Older strict readers reject `moveOnAtPct` too, so
 * coordinators send it only to owner clients that ask with the X-Vorteo-Account-Order-Floor
 * header, admission readers that ask with `accountOrderFloor=1`, and daemons that report
 * `accountOrderFloor`.
 */
export const InstallationProviderPolicySchema = ProviderOverrideSchema.pick({
  label: true,
  description: true,
  models: true,
  additionalModels: true,
  disallowedTools: true,
  paseoTools: true,
  enabled: true,
  automaticPrimary: true,
  order: true,
  moveOnAtPct: true,
}).strict();
export const InstallationProviderSchema = z.strictObject({
  id: z.string().min(1),
  providerType: z.string().min(1),
  removed: z.boolean().optional(),
  accountId: z.string().uuid().optional(),
  accountSetup: z
    .discriminatedUnion("provider", [
      z.strictObject({
        provider: z.enum(["codex", "claude"]),
        creationId: z.string().uuid(),
        /** Claude only. Absent means a setup-token account; "full" is web sign-in whose
         * grant the Host keeps and refreshes. Older daemons reject the field, so it is set
         * only after every environment advertises claudeFullSignIn. */
        signIn: z.literal("full").optional(),
      }),
      z.strictObject({
        provider: z.literal("gateway"),
        creationId: z.string().uuid(),
        address: z.string().min(1).max(2048),
        plainHttp: z.boolean().optional(),
        signIn: z.never().optional(),
      }),
      z.strictObject({
        provider: z.literal("generic"),
        baseProviderId: z.string().min(1).max(64),
        creationId: z.string().uuid(),
        options: z.record(z.string(), JsonValueSchema).optional(),
        signIn: z.never().optional(),
      }),
    ])
    .optional(),
  bindings: z.record(z.string().min(1), z.string().min(1)),
  policy: InstallationProviderPolicySchema,
});
export type InstallationProvider = z.infer<typeof InstallationProviderSchema>;
export type InstallationProviderPolicy = z.infer<typeof InstallationProviderPolicySchema>;

export const InstallationProviderProjectionSchema = z.strictObject({
  definitions: z.array(InstallationProviderSchema),
  excludedIds: z.array(z.string().min(1)),
});
