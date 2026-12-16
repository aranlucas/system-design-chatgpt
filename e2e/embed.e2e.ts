import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("a cross-site editor exchanges the fragment for a partitioned session", async ({
  browser,
  app,
}) => {
  const editor = "https://editor.example";
  const ticket = crypto.randomUUID();
  const id = "board1234";
  let redeemed = "";
  let cookie = "";
  await browser.route(editor + "/embed.html*", (route) =>
    route.fulfill({ path: "public/embed.html" }),
  );
  await browser.route(editor + "/api/embed/" + id, (route) => {
    redeemed = route.request.postData ?? "";

    return route.fulfill({
      status: 204,
      headers: {
        "set-cookie":
          "__Host-editor-board1234=session; Path=/; Secure; Partitioned; SameSite=None; HttpOnly\nmain=browser; Path=/; Secure; SameSite=Lax",
      },
    });
  });
  await browser.route(editor + "/d/" + id + "?*", (route) => {
    cookie = route.request.headers.cookie ?? "";

    return route.fulfill({
      contentType: "text/html",
      body: '<script>parent.postMessage(location.href,"*")</script>',
    });
  });
  await app.open("/");

  const url = await browser.evaluate(
    (src: string) =>
      new Promise<string>((resolve) => {
        const frame = document.createElement("iframe");
        window.addEventListener("message", (event) => {
          if (event.source === frame.contentWindow && event.origin === new URL(src).origin) {
            resolve(String(event.data));
          }
        });
        frame.src = src + encodeURIComponent(location.origin);
        document.body.append(frame);
        setTimeout(() => resolve("timeout"), 5000);
      }),
    editor + "/embed.html#id=" + id + "&ticket=" + ticket + "&host_origin=",
  );

  expect(redeemed).toBe(ticket);
  expect(url.startsWith(editor + "/d/" + id + "?host_origin=")).toBe(true);
  expect(url).not.toContain(ticket);
  expect(cookie).toBe("__Host-editor-board1234=session");
});
