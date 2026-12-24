import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { checkWebBoot } from "./live-dev-boot-smoke.mjs";

test("a cold anonymous browser distinguishes a mounted app from boot failures", async (t) => {
  let content;
  let bundleRequests = 0;
  // How many bundle answers still hold the code from before the promotion.
  let oldAnswers = 0;
  let failedAnswers = 0;
  const server = createServer((request, response) => {
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers.authorization, undefined);
    if (request.url === "/entry.bundle") {
      bundleRequests++;
      if (failedAnswers-- > 0) {
        response.writeHead(500).end();
        return;
      }
      response.writeHead(bundleRequests === 1 ? 503 : 200, {
        "Content-Type": "application/javascript",
      });
      // Simulate a watcher invalidating the graph after the warm-up GET.
      const body = oldAnswers-- > 0 ? '"previous"' : '"candidate"';
      if (bundleRequests === 3) setTimeout(() => response.end(body), 1600);
      else response.end(body);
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

  // Metro has not heard of the merge yet: its instant answer is the previous app, which
  // could never show the marker. The page opens only once the bundle carries it.
  oldAnswers = 3;
  await boot(1400);
  assert.equal(bundleRequests, 8);
  // Half-way through noticing, Metro cannot resolve a new file. Only a lasting error refuses.
  failedAnswers = 2;
  await boot(1400);
  failedAnswers = Infinity;
  await assert.rejects(
    checkWebBoot({ port, nonce: "candidate", errorGraceMs: 300 }),
    /returned HTTP 500/,
  );
  failedAnswers = 0;
  oldAnswers = Infinity;
  await assert.rejects(
    checkWebBoot({ port, nonce: "candidate", noticeTimeoutMs: 300 }),
    /still serves the previous code/,
  );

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
