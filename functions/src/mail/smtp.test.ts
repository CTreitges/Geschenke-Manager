import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mailErrorCode, sendMailViaSmtp } from "./smtp";

const MAIL = { to: "ben@example.org", subject: "Betreff", html: "<p>geheimer-link</p>", text: "geheimer-link" };
const CONFIG = { user: "smtp-login", pass: "smtp-pass", from: "App <app@example.org>" };

const logged: string[] = [];
const original = { log: console.log, error: console.error };
beforeEach(() => {
  logged.length = 0;
  const capture = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  console.log = capture;
  console.error = capture;
});
afterEach(() => Object.assign(console, original));

async function send() {
  const options: Record<string, unknown>[] = [];
  const mails: Record<string, unknown>[] = [];
  await sendMailViaSmtp(MAIL, CONFIG, (o) => {
    options.push(o);
    return {
      sendMail: async (mail) => {
        mails.push(mail);
        return { messageId: "<id-1>", response: "250 OK ben@example.org" };
      },
    };
  });
  return { options: options[0], mails };
}

describe("sendMailViaSmtp", () => {
  it("verschickt die Mail mit Absender und Zugangsdaten", async () => {
    const { options, mails } = await send();
    expect(options).toMatchObject({ port: 587, secure: false, auth: { user: "smtp-login", pass: "smtp-pass" } });
    expect(mails).toEqual([{ from: CONFIG.from, ...MAIL }]);
  });

  it("schaltet die Mitschrift von nodemailer nicht ein (sie enthält die ganze Mail)", async () => {
    const { options } = await send();
    expect(!!options.debug || !!options.logger).toBe(false);
  });

  it("schreibt weder Empfänger noch Zugangsdaten oder Inhalt ins Protokoll", async () => {
    await send();
    expect(logged.join("\n")).toContain("<id-1>");
    expect(logged.join("\n")).not.toMatch(/ben@example\.org|smtp-login|smtp-pass|geheimer-link/);
  });
});

describe("mailErrorCode", () => {
  it("nennt Codes, sonst den Fehlernamen, nie den Fehlertext", () => {
    expect(mailErrorCode(Object.assign(new Error("550 ben@example.org"), { responseCode: 550, code: "EENVELOPE" }))).toBe("550 EENVELOPE");
    expect(mailErrorCode(new TypeError("ben@example.org"))).toBe("TypeError");
    expect(mailErrorCode(undefined)).toBe("unbekannt");
  });
});
