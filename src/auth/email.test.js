import test from "node:test";
import assert from "node:assert/strict";
import { sendOtpEmail } from "./email.js";

test("email sender sends only the generated code to configured recipient using mock fetch", async () => {
  let sent;
  await sendOtpEmail({ RESEND_API_KEY: "test-secret", EMAIL_FROM: "noreply@example.test" }, "user@example.test", "123456", {
    fetchImpl: async (url, init) => {
      sent = { url, init, body: JSON.parse(init.body) };
      return new Response("{}", { status: 200 });
    }
  });
  assert.equal(sent.url, "https://api.resend.com/emails");
  assert.equal(sent.init.redirect, "error");
  assert.equal(sent.init.headers.authorization, "Bearer test-secret");
  assert.deepEqual(sent.body.to, ["user@example.test"]);
  assert.match(sent.body.text, /123456/);
});

test("email sender fails closed without configuration and redacts upstream responses", async () => {
  await assert.rejects(sendOtpEmail({}, "user@example.test", "123456"), { message: "email_service_unavailable" });
  await assert.rejects(sendOtpEmail({ RESEND_API_KEY: "secret", EMAIL_FROM: "noreply@example.test" }, "user@example.test", "123456", {
    fetchImpl: async () => new Response("sensitive provider detail", { status: 500 })
  }), { message: "email_delivery_failed" });
});
