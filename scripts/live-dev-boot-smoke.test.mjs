import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { checkWebBoot } from "./live-dev-boot-smoke.mjs";

test("a cold anonymous browser distinguishes a mounted app from boot failures", async (t) => {
  let content;
  let bundleRequests = 0;
  const server = createServer((request, response) => {
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers.authorization, undefined);
    if (request.url === "/entry.bundle") {
      bundleRequests++;
      response.writeHead(bundleRequests === 1 ? 503 : 200, {
        "Content-Type": "application/javascript",
      });
      // Simulate a watcher invalidating the graph after the warm-up GET.
      if (bundleRequests === 3) setTimeout(() => response.end(), 1600);
      else response.end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<div id="root">${content}</div>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const mounted = '<main data-live-boot="candidate">Welcome</main>';
  const boot = (timeoutMs) => checkWebBoot({ port, nonce: "candidate", timeoutMs });

  content =
    mounted +
    '<script src="/entry.bundle"></script><script>new WebSocket("ws://" + location.host + "/hot")</script>';
  // No wall-clock limit here: a loaded machine starts Chromium slowly, and the count below
  // already shows that the late entry bundle was waited for.
  await boot(1400);
  assert.equal(bundleRequests, 3);

  content =
    mounted +
    '<script>throw new TypeError("Expected a hex color, received var(--colors-status-warning)")</script>';
  await assert.rejects(boot(), /Expected a hex color/);
  content =
    mounted +
    '<script>console.warn("Compute hex colors in finishTheme before Unistyles creates CSS variables")</script>';
  await assert.rejects(boot(), /hex color calculation.*finishTheme/);
  content = mounted + '<script>console.error("Uncaught Error evaluating module")</script>';
  await assert.rejects(boot(), /fatal module error/);
  content = mounted + '<script>setTimeout(() => console.error("[RootErrorBoundary]"), 50)</script>';
  await assert.rejects(boot(), /RootErrorBoundary/);
  content = mounted + '<div data-testid="root-error-boundary">Reload</div>';
  await assert.rejects(boot(), /RootErrorBoundary/);
  content = '<div data-live-boot="candidate"></div>';
  await assert.rejects(boot(1000), /Timed out/);
  content = '<main data-live-boot="previous">Welcome</main>';
  await assert.rejects(boot(1000), /Timed out/);
});
