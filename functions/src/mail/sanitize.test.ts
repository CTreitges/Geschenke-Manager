import { describe, expect, it } from "vitest";
import { mailName, singleAddress } from "./sanitize";

describe("singleAddress", () => {
  it("nimmt übliche Adressen an und schneidet Leerraum ab", () => {
    for (const a of ["ben@example.org", "b.e-n+x@mail.example.co.at", "O'Neill_1@ex-ample.org"]) {
      expect(singleAddress(` ${a} `)).toBe(a);
    }
  });

  it("vereinheitlicht die Schreibweise der Domain", () => {
    expect(singleAddress("ben@EXAMPLE．org")).toBe("ben@example.org");
    expect(singleAddress("ben@müller.example")).toBe("ben@xn--mller-kva.example");
  });

  it("macht aus einem Tippfehler keine andere Adresse", () => {
    for (const domain of ["example.org/x", "example.org?x", "example.org#x", "example.org\\x", "example.org:25", "exa%6dple.org", "1.2.3"]) {
      expect(singleAddress(`ben@${domain}`)).toBeNull();
    }
  });

  it("lehnt unsichtbare Zeichen und Punkte am Ende ab", () => {
    for (const a of ["\u0001ben@example.org", "b\u200ben@example.org", "ben\u007f@example.org", "ben@example.org.", "ben@example..org"]) {
      expect(singleAddress(a)).toBeNull();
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

  it("bleibt auch bei riesigen Eingaben schnell", () => {
    // Ungekürzt braucht normalize() dafür mehrere Sekunden.
    const start = Date.now();
    mailName("a" + "\u0315\u0300".repeat(75_000));
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("zerschneidet beim Kürzen kein Emoji", () => {
    expect([...mailName("🎂".repeat(100))]).toHaveLength(60);
  });

  it("liefert bei falschem Typ einen leeren Namen", () => {
    expect(mailName(5)).toBe("");
    expect(mailName(undefined)).toBe("");
  });
});
