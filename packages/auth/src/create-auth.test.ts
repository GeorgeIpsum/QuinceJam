import { member, session, workspace } from "@quincejam/db";
import { eq } from "drizzle-orm";
import { afterAll, expect, it, vi } from "vitest";
import { createAuth } from "./index";
import { auth, close, db, env, fresh, lastMail, otpSignIn, post } from "./test-setup";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterAll(close);

it("password sign-up yields no session until the email is verified", async () => {
  const creds = { email: fresh("pw"), password: "correct horse battery" };
  const up = await post(auth, "/sign-up/email", { ...creds, name: "Pat" });
  expect([up.status, up.headers.get("set-auth-token")]).toEqual([200, null]);
  expect((await post(auth, "/sign-in/email", creds)).status).toBe(403);
  const mail = lastMail(creds.email);
  expect(mail).toMatchObject({
    template: "verify-email",
    channel: "email",
    idempotencyKey: expect.stringMatching(/^verify-email:[0-9a-f]{64}$/),
  });
  expect(mail.tags.url).toMatch(/^http:\/\/api\.test\/auth\/verify-email\?token=/);
  await auth.handler(new Request(mail.tags.url ?? ""));
  const signedIn = await post(auth, "/sign-in/email", creds);
  expect([signedIn.status, typeof signedIn.headers.get("set-auth-token")]).toEqual([200, "string"]);
});

it("email OTP signs in, with UUIDv7 ids, one personal workspace and an active workspace", async () => {
  const email = fresh("otp");
  const { user } = (await (await otpSignIn(auth, email)).json()) as {
    user: { id: string; emailVerified: boolean };
  };
  expect(lastMail(email)).toMatchObject({
    template: "email-otp",
    tags: { purpose: "sign-in", code: expect.stringMatching(/^\d{6}$/) },
  });
  expect([user.id, user.emailVerified]).toEqual([expect.stringMatching(UUID_V7), true]);
  await otpSignIn(auth, email); // a second sign-in creates no second workspace
  const memberships = await db.select().from(member).where(eq(member.userId, user.id));
  expect(memberships).toMatchObject([{ role: "owner" }]);
  const [ws] = await db
    .select()
    .from(workspace)
    .where(eq(workspace.id, memberships[0]?.workspaceId ?? ""));
  expect(ws).toMatchObject({
    name: "Personal",
    slug: `personal-${user.id.replaceAll("-", "").slice(-12)}`,
  });
  const [s] = await db.select().from(session).where(eq(session.userId, user.id));
  expect([s?.id, s?.activeOrganizationId]).toEqual([expect.stringMatching(UUID_V7), ws?.id]);
});

it("magic link and password reset go through the messenger", async () => {
  const email = fresh("ml");
  await post(auth, "/sign-in/magic-link", { email, callbackURL: "http://web.test/" });
  expect(lastMail(email)).toMatchObject({
    template: "magic-link",
    tags: { url: expect.stringMatching(/^http:\/\/api\.test\/auth\/magic-link\/verify\?token=/) },
  });
  await otpSignIn(auth, email);
  await post(auth, "/request-password-reset", { email, redirectTo: "http://web.test/reset" });
  expect(lastMail(email)).toMatchObject({
    template: "reset-password",
    tags: { url: expect.stringContaining("/auth/reset-password/") },
  });
});

it("email OTP also verifies an address and resets a password", async () => {
  // spec 6: "Email OTP for sign-in, verification and password reset"; the test above covers only sign-in
  const creds = { email: fresh("ov"), password: "correct horse battery" };
  await post(auth, "/sign-up/email", { ...creds, name: "Vee" });
  expect((await post(auth, "/sign-in/email", creds)).status).toBe(403); // not verified yet
  await post(auth, "/email-otp/send-verification-otp", {
    email: creds.email,
    type: "email-verification",
  });
  expect(lastMail(creds.email)).toMatchObject({
    template: "email-otp",
    tags: { purpose: "email-verification", code: expect.stringMatching(/^\d{6}$/) },
  });
  expect(
    (
      await post(auth, "/email-otp/verify-email", {
        email: creds.email,
        otp: lastMail(creds.email).tags.code,
      })
    ).status,
  ).toBe(200);
  expect((await post(auth, "/sign-in/email", creds)).status).toBe(200); // verified by the code; no link was opened

  await post(auth, "/email-otp/send-verification-otp", {
    email: creds.email,
    type: "forget-password",
  });
  expect(lastMail(creds.email)).toMatchObject({
    template: "email-otp",
    tags: { purpose: "forget-password" },
  });
  const next = "another correct horse";
  const reset = await post(auth, "/email-otp/reset-password", {
    email: creds.email,
    otp: lastMail(creds.email).tags.code,
    password: next,
  });
  expect(reset.status).toBe(200);
  expect((await post(auth, "/sign-in/email", creds)).status).toBe(401); // the old password no longer works
  expect((await post(auth, "/sign-in/email", { ...creds, password: next })).status).toBe(200);
});

it("cookies cross subdomains only with COOKIE_DOMAIN and single-host off", async () => {
  const cookieOf = async (extra: object) =>
    (await otpSignIn(createAuth({ ...env, ...extra }, { db }), fresh("ck"))).headers.get(
      "set-cookie",
    ) ?? "";
  expect(await cookieOf({})).not.toMatch(/domain=/i);
  expect(await cookieOf({ COOKIE_DOMAIN: ".quincejam.com" })).toMatch(/domain=\.?quincejam\.com/i);
  expect(await cookieOf({ COOKIE_DOMAIN: ".quincejam.com", QJ_SINGLE_HOST: "true" })).not.toMatch(
    /domain=/i,
  );
});

it("pins the options the spec fixes", () => {
  const o = createAuth(
    { ...env, TRUSTED_ORIGINS: "https://a.example, https://b.example" },
    { db },
  ).options;
  expect([o.baseURL, o.basePath]).toEqual(["http://api.test/auth", "/auth"]);
  expect(o.session?.cookieCache).toEqual({ enabled: true, maxAge: 300 });
  expect(o.trustedOrigins).toEqual(["http://web.test", "https://a.example", "https://b.example"]);
  expect(o.emailAndPassword).toMatchObject({ enabled: true, requireEmailVerification: true });
  expect([
    o.rateLimit?.enabled,
    createAuth({ ...env, QJ_ENV: "production" }, { db }).options.rateLimit?.enabled,
  ]).toEqual([false, true]);
});

it("rate limits by CF-Connecting-IP, whatever X-Forwarded-For a client sends", async () => {
  const limited = createAuth({ ...env, QJ_ENV: "production" }, { db });
  // Three sign-in requests per 10 s; the limiter counts a request before it reads the body.
  const from = async (ip: string, forwardedFor: string) =>
    (
      await post(
        limited,
        "/sign-in/email",
        {},
        { "cf-connecting-ip": ip, "x-forwarded-for": forwardedFor },
      )
    ).status;
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push(await from("203.0.113.70", "198.51.100.1"));
  expect(statuses).toEqual([400, 400, 400, 429]);
  expect(await from("203.0.113.70", "198.51.100.2")).toBe(429); // a new header value is no new budget
  expect(await from("203.0.113.71", "198.51.100.1")).toBe(400); // and cannot use up another client's
  expect(limited.options.advanced?.ipAddress).toEqual({ ipAddressHeaders: ["cf-connecting-ip"] });
});

it("hands messenger sends to waitUntil when one is given", async () => {
  const waitUntil = vi.fn((p: Promise<unknown>) => void p);
  const email = fresh("wu");
  await post(createAuth(env, { db, waitUntil }), "/email-otp/send-verification-otp", {
    email,
    type: "sign-in",
  });
  expect(waitUntil).toHaveBeenCalled();
  await Promise.all(waitUntil.mock.calls.map(([p]) => p));
  expect(lastMail(email).template).toBe("email-otp");
});
