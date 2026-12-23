/// <reference types="node" />
import { readFileSync } from "node:fs";
import { expect } from "e2e";
import { test } from "@e2e-dev/web";

const socketFixture = `
    window.__updates = [];
    class Socket extends EventTarget {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      readyState = 0; bufferedAmount = 0; protocol = ''; extensions = '';
      constructor(url) {
        super(); this.url = url; window.__socket = this;
        setTimeout(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
          if (!window.__updates.length) this.init();
        }, 0);
      }
      init(elements = []) {
        this.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ type: 'init', elements, name: 'Reconnect board' })
        }));
      }
      send(data) {
        const message = JSON.parse(data);
        if (message.type === 'update') window.__updates.push(message);
      }
      close() { this.readyState = 3; }
    }
    window.WebSocket = Socket;
`;

// A controlled socket transport drops an outgoing frame and repeats the server's
// empty init. The real editor must resend the unchanged local element.
test("reconnect resends a local element missing from the server receipt", async ({
  app,
  browser,
  screen,
}) => {
  await browser.route("**/api/d/reconnect123", (route) => route.fulfill({ status: 503 }));
  await browser.addInitScript(`
    history.replaceState(null, "", "/d/reconnect123");
${socketFixture}
  `);
  await app.open("/");
  await expect
    .poll(() =>
      browser.evaluate(
        "Boolean(window.excalidrawAPI && document.title.includes('Reconnect board'))",
      ),
    )
    .toBe(true);
  await browser.evaluate(`() => {
    window.excalidrawAPI.updateScene({ elements: [{
      id: 'lost-element', type: 'rectangle', x: 100, y: 100,
      width: 160, height: 70, version: 1, versionNonce: 1,
      isDeleted: false, index: 'a0', seed: 1, angle: 0,
      strokeColor: '#000000', backgroundColor: 'transparent', fillStyle: 'solid',
      strokeWidth: 1, strokeStyle: 'solid', roughness: 0, opacity: 100,
      groupIds: [], frameId: null, boundElements: null, link: null,
      locked: false, updated: 1, roundness: null
    }] });
  }`);
  await expect.poll(() => browser.evaluate("window.__updates.length")).toBe(1);
  await browser.evaluate("window.__socket.init()");
  await expect.poll(() => browser.evaluate("window.__updates.length")).toBe(2);
  expect(await browser.evaluate("window.__updates[1].elements.map(element => element.id)")).toEqual(
    ["lost-element"],
  );

  // The second frame reached storage. Hold back its snapshot on the next
  // connection while the user moves the same rectangle.
  await browser.evaluate(`() => {
    window.__socket.close();
    window.__socket.dispatchEvent(new CloseEvent('close', { code: 1006 }));
  }`);
  await expect.poll(() => browser.evaluate("window.__socket.readyState")).toBe(1);
  await browser.evaluate(`async () => {
    const stored = window.__updates[1].elements;
    window.excalidrawAPI.updateScene({ elements: [{
      ...stored[0], x: 250, version: 2, versionNonce: 2
    }] });
    // Leave time for a normal edit batch before the delayed receipt.
    await new Promise(resolve => setTimeout(resolve, 250));
    window.__beforeInit = window.__updates.length;
    window.__socket.init(stored);
  }`);
  await expect
    .poll(() => browser.evaluate("window.__updates.length > window.__beforeInit"))
    .toBe(true);
  expect(await browser.evaluate("window.__updates.length")).toBe(3);
  expect(await browser.evaluate("window.__updates[2].elements.map(e => [e.id, e.x])")).toEqual([
    ["lost-element", 250],
  ]);
  expect(await browser.evaluate("window.excalidrawAPI.getSceneElements().map(e => e.x)")).toEqual([
    250,
  ]);

  // A policy close must freeze the local canvas instead of retrying like 1006.
  await browser.evaluate(`() => {
    const socket = window.__socket;
    socket.close();
    socket.dispatchEvent(new CloseEvent('close', {code:1008,reason:'Sign in again'}));
  }`);
  await expect(screen.getByRole("alert")).toBeVisible();
  await expect(screen.getByRole("link", { name: "Sign in again" })).toBeVisible();
  await expect(screen.getByRole("button", { name: "Download local copy" })).toBeVisible();
  await expect
    .poll(() => browser.evaluate("window.excalidrawAPI.getAppState().viewModeEnabled"))
    .toBe(true);
  expect(await browser.evaluate("window.excalidrawAPI.getSceneElements().map(e=>e.x)")).toEqual([
    250,
  ]);
  expect(
    await browser.evaluate("document.querySelector('[role=alert] a').getAttribute('href')"),
  ).toBe("/api/auth/login?returnTo=%2Fd%2Freconnect123");
  expect(await browser.evaluate("window.__socket.readyState")).toBe(3);
});

test("an expired embedded editor asks its host to reopen the current diagram", async ({
  app,
  browser,
}) => {
  const html = readFileSync(".cloudflare/output/v1/workers/default/assets/index.html", "utf8");
  await browser.route("**/d/reconnect123?*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: html.replace("<head>", "<head><script>" + socketFixture + "</script>"),
    }),
  );
  await app.open("/");
  await browser.evaluate(`() => {
    const frame=document.createElement('iframe');
    frame.id='editor';
    frame.src='/d/reconnect123?host_origin='+encodeURIComponent(location.origin);
    window.addEventListener('message',event=>{
      if(event.source===frame.contentWindow) window.__lastMessage=event.data.type;
    });
    document.body.append(frame);
  }`);
  await expect
    .poll(() =>
      browser.evaluate(
        "document.querySelector('#editor').contentDocument.title.includes('Reconnect board')",
      ),
    )
    .toBe(true);
  await browser.evaluate(`() => {
    const frame = document.querySelector('#editor').contentWindow;
    frame.__socket.close();
    frame.__socket.dispatchEvent(new frame.CloseEvent('close',{code:1008,reason:'Sign in again'}));
  }`);
  await expect
    .poll(() =>
      browser.evaluate(
        "document.querySelector('#editor').contentDocument.querySelector('[role=alert] button:last-child')?.textContent",
      ),
    )
    .toBe("Reopen diagram");
  await browser.evaluate(
    "document.querySelector('#editor').contentDocument.querySelector('[role=alert] button:last-child').click()",
  );
  await expect.poll(() => browser.evaluate("window.__lastMessage")).toBe("system-design.reopen");
});

for (const status of [401, 403]) {
  test(`a rejected reconnect freezes the editor when diagram access returns ${status}`, async ({
    app,
    browser,
    screen,
  }) => {
    if (status === 403) {
      await browser.route("**/api/d/reconnect123", (route) => route.fulfill({ status }));
    }

    await browser.addInitScript(`
      history.replaceState(null, "", "/d/reconnect123");
      window.NativeSocket = window.WebSocket;
      ${socketFixture}
    `);
    await app.open("/");
    await expect
      .poll(() => browser.evaluate("document.title.includes('Reconnect board')"))
      .toBe(true);

    // Let the local worker reject Chromium's real, unauthenticated upgrade.
    // A normal disconnect starts the retry without triggering an access probe.
    await browser.evaluate(`() => {
      window.WebSocket = class extends window.NativeSocket {
        constructor(...args) {
          super(...args);
          this.addEventListener('close', event => window.__upgradeClose = event.code);
        }
      };
      window.__socket.close();
      window.__socket.dispatchEvent(new CloseEvent('close', { code: 1001 }));
    }`);
    await expect.poll(() => browser.evaluate("window.__upgradeClose")).toBe(1006);
    await expect(screen.getByRole("alert")).toBeVisible();
    await expect(screen.getByRole("link", { name: "Sign in again" })).toBeVisible();
    await expect(screen.getByRole("button", { name: "Download local copy" })).toBeVisible();
    await expect
      .poll(() => browser.evaluate("window.excalidrawAPI.getAppState().viewModeEnabled"))
      .toBe(true);
  });
}

const closeSocket = (code: number, reason: string) => `() => {
  window.__closed = window.__socket;
  window.__closed.close();
  window.__closed.dispatchEvent(
    new CloseEvent('close', { code: ${code}, reason: '${reason}' })
  );
}`;

const reconnected = "window.__socket !== window.__closed && window.__socket.readyState === 1";

test("an invalid message close keeps the canvas editable and reconnects", async ({
  app,
  browser,
  screen,
}) => {
  await browser.addInitScript(`
    history.replaceState(null, "", "/d/reconnect123");
    ${socketFixture}
  `);
  await app.open("/");
  await expect
    .poll(() => browser.evaluate("document.title.includes('Reconnect board')"))
    .toBe(true);
  await browser.evaluate(closeSocket(4400, "Invalid canvas message"));
  await expect(screen.getByText("Offline, reconnecting…")).toBeVisible();
  await expect(screen.getByRole("button", { name: "Download local copy" })).toHaveCount(0);
  await expect(screen.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => browser.evaluate(reconnected), { timeout: 10_000 }).toBe(true);
});

// The room refuses the edit twice, then accepts it. Reconnecting alone must not clear the
// notice, because the edit is unsaved until the room says otherwise.
test("a full board offers a local copy until the unsaved edit is stored", async ({
  app,
  browser,
  screen,
}) => {
  const status = screen.getByText(
    "Diagram is full. Your latest changes are not saved. Reconnecting…",
  );

  const download = screen.getByRole("button", { name: "Download local copy" });

  await browser.addInitScript(`
    history.replaceState(null, "", "/d/reconnect123");
    ${socketFixture}
  `);
  await app.open("/");
  await expect
    .poll(() => browser.evaluate("document.title.includes('Reconnect board')"))
    .toBe(true);
  await browser.evaluate(`() => {
    window.excalidrawAPI.addFiles([{
      id: 'unsaved-file', mimeType: 'image/gif', created: 1,
      dataURL: 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA='
    }]);
    const base = {
      x: 300, y: 200, width: 160, height: 70, version: 1, versionNonce: 1,
      isDeleted: false, seed: 1, angle: 0,
      strokeColor: '#000000', backgroundColor: 'transparent', fillStyle: 'solid',
      strokeWidth: 1, strokeStyle: 'solid', roughness: 0, opacity: 100,
      groupIds: [], frameId: null, boundElements: null, link: null,
      locked: false, updated: 1, roundness: null
    };
    window.excalidrawAPI.updateScene({ elements: [
      { ...base, id: 'unsaved-element', type: 'rectangle', index: 'a0' },
      { ...base, id: 'unsaved-image', type: 'image', index: 'a1', x: 500,
        fileId: 'unsaved-file', status: 'pending', scale: [1, 1], crop: null }
    ] });
  }`);
  await expect.poll(() => browser.evaluate("window.__updates.length > 0")).toBe(true);

  await browser.evaluate(closeSocket(4413, "Diagram element limit reached"));
  await expect(status).toBeVisible();
  await expect(download).toBeVisible();
  await app.screenshot("close-4413");
  await expect(screen.getByRole("alert")).toHaveCount(0);
  expect(await browser.evaluate("window.excalidrawAPI.getAppState().viewModeEnabled")).toBe(false);

  const file = await browser.waitForDownload(() => download.click());
  expect(file.suggestedFilename).toBe("reconnect123.excalidraw");
  const copy: unknown = JSON.parse(readFileSync(file.absolutePath, "utf8"));
  expect(copy).toMatchObject({
    elements: [{ id: "unsaved-element" }, { id: "unsaved-image" }],
    files: { "unsaved-file": { mimeType: "image/gif" } },
  });

  const resend = async () => {
    await expect.poll(() => browser.evaluate(reconnected), { timeout: 15_000 }).toBe(true);
    await browser.evaluate(`() => {
      window.__beforeInit = window.__updates.length;
      window.__socket.init();
    }`);
    await expect
      .poll(() => browser.evaluate("window.__updates.length > window.__beforeInit"))
      .toBe(true);
  };

  await resend();
  await expect(download).toBeVisible();
  await browser.evaluate(closeSocket(4413, "Diagram element limit reached"));
  await resend();
  await expect(download).toBeVisible();

  expect(await browser.evaluate("window.__updates.at(-1).confirm")).toBe(true);
  await browser.evaluate(`window.__socket.dispatchEvent(
    new MessageEvent('message', { data: JSON.stringify({ type: 'saved' }) })
  )`);
  await expect(download).toHaveCount(0);
  await expect(status).toHaveCount(0);
});
