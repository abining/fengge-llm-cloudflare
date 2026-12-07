export async function sendOtpEmail(env, email, code, { fetchImpl = globalThis.fetch } = {}) {
  if (typeof env.RESEND_API_KEY !== "string" || !env.RESEND_API_KEY || typeof env.EMAIL_FROM !== "string" || !env.EMAIL_FROM) {
    throw new Error("email_service_unavailable");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [email],
        subject: "Your sign-in code",
        text: `Your verification code is ${code}. It expires in 10 minutes. If you did not request it, you can ignore this email.`
      })
    });
    if (!response.ok) throw new Error("email_delivery_failed");
  } catch {
    throw new Error("email_delivery_failed");
  } finally {
    clearTimeout(timer);
  }
}
