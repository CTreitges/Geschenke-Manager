import { describe, expect, it } from "vitest";
import { mailName, singleAddress } from "./sanitize";

describe("singleAddress", () => {
  it("nimmt übliche Adressen an und schneidet Leerraum ab", () => {
    for (const a of ["ben@example.org", "b.e-n+x@mail.example.co.at", "jörg@müller.example"]) {
      expect(singleAddress(` ${a} `)).toBe(a);
    }
  });

  it("lehnt Listen, Anzeigenamen, Überlänge und falsche Typen ab", () => {
    const bad = ["a@example.org,b@example.org", "Ben <a@example.org>", "a@b", "a@@example.org", "", `${"a".repeat(250)}@example.org`, null, undefined, 7, {}];
    for (const value of bad) expect(singleAddress(value)).toBeNull();
  });
});

describe("mailName", () => {
  it("macht aus Adressen im Namen keinen klickbaren Link", () => {
    expect(mailName("https://example.com/x")).toBe("https example. com x");
    expect(mailName("example．com")).toBe("example. com");
    expect(mailName("a@example.org")).toBe("a example. org");
    expect(mailName("example..com")).toBe("example.. com");
  });

  it("lässt Auslassungspunkte zusammen", () => {
    expect(mailName("Ben…")).toBe("Ben...");
  });

  it("entfernt Umbrüche und unsichtbare Zeichen", () => {
    expect(mailName("Ben\r\n\u202eAna\u200b")).toBe("Ben Ana");
  });

  it("zerschneidet beim Kürzen kein Emoji", () => {
    expect([...mailName("🎂".repeat(100))]).toHaveLength(60);
  });

  it("liefert bei falschem Typ einen leeren Namen", () => {
    expect(mailName(5)).toBe("");
    expect(mailName(undefined)).toBe("");
  });
});
