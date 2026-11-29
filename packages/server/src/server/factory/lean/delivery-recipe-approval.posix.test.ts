import { chmod, mkdtemp, readFile, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  FactoryConfigV1Schema,
  factoryLeanDeliveryRecipeApprove,
  factoryLeanDeliveryRecipeInspect,
} from "@getpaseo/server/factory-lean";
import { expect, it, vi } from "vitest";
import { createDeliveryRecipeApproval } from "./delivery-recipe-approval.js";
import { createDeliveryRecipeGrantStore } from "./delivery-recipe-grant.js";
import { createLeanHandlers } from "./handlers.js";
import {
  createLeanOwnerIngress,
  forwardLeanOwnerAction,
  listenLeanOwnerIngress,
} from "./owner-ingress.js";

const installationId = "00000000-0000-4000-8000-000000000017";
const serverId = "test-host";
const projectId = "project";
const token = "x".repeat(43);

async function fixture() {
  const home = await mkdtemp(join(await realpath(tmpdir()), "f1-grant-"));
  const config = FactoryConfigV1Schema.parse(
    JSON.parse(
      await readFile(new URL("./delivery/mira-vorteo-factory.json", import.meta.url), "utf8"),
    ),
  );
  const recipe = config.release!;
  const binding = {
    primary: serverId + "/" + projectId,
    repository: "owner/repo",
    repositoryId: "24",
    branch: "main",
    revision: "a".repeat(40),
    recipeDigest: "b".repeat(64),
    checkoutDigest: "c".repeat(64),
  };
  let authorized = true;
  let owner = true;
  let current = true;
  let ingressChecksBeforeExpiry: number | null = null;
  const store = createDeliveryRecipeGrantStore(home, async () => authorized);
  const readCurrent = vi.fn(async () => ({
    installationId,
    projectRoot: home,
    review: { binding: { ...binding }, recipe, files: [] },
  }));
  const approval = createDeliveryRecipeApproval({
    store,
    now: () => new Date("2026-11-29T12:00:00Z"),
    readCurrent,
    stillCurrent: async () => current,
  });
  const handlers = createLeanHandlers(() => null, undefined, {
    ownerIngressReady: async () => {
      if (ingressChecksBeforeExpiry !== null && --ingressChecksBeforeExpiry === 0) {
        owner = false;
        ingressChecksBeforeExpiry = null;
      }
      return true;
    },
    recipeGrantSupported: () => true,
    inspectRecipeGrant: approval.inspect,
    approveRecipeGrant: approval.approve,
  });
  const bridge = createLeanOwnerIngress({
    installationId,
    serverId,
    localOrigins: new Set(),
    handlers,
    sessions: { expiresAt: (value) => (owner && value === token ? "2027-01-01T00:00:00Z" : null) },
  });
  return {
    home,
    store,
    approval,
    binding,
    bridge,
    handlers,
    readCurrent,
    setAuthorized: (value: boolean) => {
      authorized = value;
    },
    setOwner: (value: boolean) => {
      owner = value;
    },
    expireOnFinalIngressCheck: () => {
      ingressChecksBeforeExpiry = 2;
    },
    setCurrent: (value: boolean) => {
      current = value;
    },
  };
}

it("binds approval to the owner-only socket and refuses same-head replay after a saved grant", async () => {
  const f = await fixture();
  const socketPath = join(f.home, "reconcile", "owner.sock");
  const listener = await listenLeanOwnerIngress(socketPath, f.bridge);
  function send(method: string, input: unknown, ownerSession = token) {
    return forwardLeanOwnerAction({
      installationId,
      serverId,
      ownerSession,
      socketPath,
      action: { method, input },
    });
  }
  try {
    const inspect = factoryLeanDeliveryRecipeInspect.name;
    const approve = factoryLeanDeliveryRecipeApprove.name;
    await expect(
      f.handlers.invokeSocket(
        inspect,
        { projectId },
        {
          principalId: "owner",
          credential: "password",
        },
      ),
    ).rejects.toThrow("Unlock installation owner controls");
    await expect(f.handlers.invokeAgent("agent", approve, { projectId })).rejects.toThrow();
    await expect(send(inspect, { projectId }, "y".repeat(43))).resolves.toMatchObject({
      status: 401,
    });
    expect(f.readCurrent).not.toHaveBeenCalled();

    const proposal = await send(inspect, { projectId });
    expect(proposal.status).toBe(200);
    expect(proposal.body).toMatchObject({
      output: { preview: { binding: f.binding, expectedGrantId: null } },
    });
    const input = { projectId, binding: f.binding, expectedGrantId: null };
    await expect(
      send(approve, { ...input, binding: { ...f.binding, branch: "new-default" } }),
    ).resolves.toMatchObject({ status: 200, body: { output: { refused: expect.any(String) } } });
    expect(await f.store.read(projectId)).toBeNull();

    f.expireOnFinalIngressCheck();
    expect((await send(approve, input)).status).not.toBe(200);
    expect(await f.store.read(projectId)).toBeNull();
    f.setOwner(true);

    const accepted = await send(approve, input);
    expect(accepted.status).toBe(200);
    const persisted = await f.store.read(projectId);
    expect(persisted).toMatchObject({
      grant: { ...f.binding, id: expect.any(String) },
      priorRevisions: [],
    });
    await expect(send(approve, input)).resolves.toMatchObject({
      status: 200,
      body: { output: { refused: expect.any(String) } },
    });
    expect(await f.store.read(projectId)).toEqual(persisted);
    await expect(send(inspect, { projectId })).resolves.toMatchObject({
      body: { output: { preview: { expectedGrantId: persisted!.grant.id } } },
    });

    const second = {
      projectId,
      expectedGrantId: persisted!.grant.id,
      binding: {
        ...f.binding,
        revision: "d".repeat(40),
      },
    };
    f.binding.revision = second.binding.revision;
    f.setCurrent(false);
    await expect(send(approve, second)).resolves.toMatchObject({
      body: { output: { refused: expect.any(String) } },
    });
    f.setCurrent(true);
    const results = await Promise.all([send(approve, second), send(approve, second)]);
    expect(
      results.filter(({ body }) => "output" in body && "grant" in (body.output as object)),
    ).toHaveLength(1);
    expect(await f.store.read(projectId)).toMatchObject({
      grant: { revision: second.binding.revision },
      priorRevisions: ["a".repeat(40)],
    });
    f.setOwner(false);
    await expect(send(inspect, { projectId })).resolves.toMatchObject({ status: 401 });
  } finally {
    await promisify(listener.close.bind(listener))();
    await rm(f.home, { recursive: true, force: true });
  }
});

it("leaves the grant untouched on late expiry, custody failure, or a redirected file", async () => {
  const f = await fixture();
  const input = { projectId, binding: f.binding, expectedGrantId: null };
  try {
    await expect(
      f.approval.approve(input, async () => {
        throw new Error("expired");
      }),
    ).rejects.toThrow("expired");
    expect(await f.store.read(projectId)).toBeNull();
    await expect(f.approval.approve(input, async () => {})).resolves.toMatchObject({
      grant: { revision: f.binding.revision },
    });
    const prior = await f.store.read(projectId);
    f.setAuthorized(false);
    await expect(f.store.read(projectId)).rejects.toThrow("not private");
    f.setAuthorized(true);
    const path = join(f.home, "factory-recipe-grants", projectId + ".json");
    await chmod(path, 0o644);
    await expect(f.store.read(projectId)).rejects.toThrow("not private");
    await chmod(path, 0o600);
    expect(await f.store.read(projectId)).toEqual(prior);
    await rename(path, path + ".saved");
    await symlink(path + ".saved", path);
    await expect(f.store.read(projectId)).rejects.toThrow("not private");
    await expect(f.approval.approve(input, async () => {})).rejects.toThrow("not private");
  } finally {
    await rm(f.home, { recursive: true, force: true });
  }
});

it("preserves the original history when the approval reaches its lineage limit", async () => {
  const f = await fixture();
  const oldGrant = {
    ...f.binding,
    id: "00000000-0000-4000-8000-000000000018",
    approvedAt: "2026-11-29T12:00:00.000Z",
  };
  const priorRevisions = Array.from({ length: 128 }, (_, i) => i.toString(16).padStart(40, "0"));
  try {
    await expect(
      f.store.compareAndSet(
        projectId,
        null,
        async () => ({
          version: 1,
          projectId,
          installationId,
          grant: oldGrant,
          priorRevisions,
        }),
        async () => true,
      ),
    ).resolves.toEqual(oldGrant);
    f.binding.revision = "e".repeat(40);
    await expect(
      f.approval.approve(
        {
          projectId,
          binding: f.binding,
          expectedGrantId: oldGrant.id,
        },
        async () => {},
      ),
    ).resolves.toMatchObject({ refused: expect.any(String) });
    expect(await f.store.read(projectId)).toMatchObject({ grant: oldGrant, priorRevisions });
  } finally {
    await rm(f.home, { recursive: true, force: true });
  }
});
